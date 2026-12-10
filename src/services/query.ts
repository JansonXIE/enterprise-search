import { generateText } from 'ai';
import { chatModel } from './llm';
import { extractKeywords } from './text';
import type { SearchPlan } from './types';

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

// 改写只需要最近几轮上下文来补全指代
const HISTORY_TURNS = 6;
const HISTORY_CHARS_PER_TURN = 600;
const REWRITE_TIMEOUT_MS = 10000;

const ISSUE_KEY_RE = /\b[A-Z][A-Z0-9_]+-\d+\b/g;

const REWRITE_PROMPT = `你是企业内部知识检索系统的查询改写模块。检索后端是 Confluence（wiki）和 Jira（issue），它们只支持关键词检索，不理解自然语言。
根据对话历史，把用户最后一个问题改写成检索计划，只输出一个 JSON 对象，不要输出任何其他内容：
{
  "needSearch": boolean,        // 寒暄、致谢、仅针对上文回答的总结/翻译/改写等无需检索时为 false
  "standaloneQuery": string,    // 补全代词和省略后、脱离上下文也能理解的完整问题，语言与用户一致
  "keywords": string[],         // 1~4 个核心检索词：描述“主题”的实体名、产品/模块名、术语、报错信息；按重要性排序
  "expansions": string[],       // 0~5 个扩展词：同义词、中英文对照、缩写与全称，用于扩大召回
  "issueKeys": string[]         // 问题或上下文中明确指向的 Jira issue key，如 "ABC-123"
}
要求：
- keywords 只放主题词，不要放表达意图的泛化词（如“解决、方案、方法、问题、原因、报错、失败、步骤、流程、文档、状态、进展”），这类词几乎每篇文档都有，会让检索结果偏离主题；
- 若问题指向某个 Jira issue，把 key 放进 issueKeys，keywords 填该 issue 的主题词（可从上下文中获取）；
- 保留专有名词、型号、版本号、错误码的原样写法；每个词尽量短（一个概念一个词），不要整句。`;

// 表达意图、几乎每篇文档都有的泛化词：不适合作为核心检索词
const INTENT_WORDS = new Set([
  '解决', '解决方案', '方案', '方法', '办法', '问题', '原因', '步骤', '流程', '文档', '资料',
  '状态', '进展', '进度', '情况', '处理', '使用', '用法', '教程', '指南', '详情', '信息',
  'solution', 'solve', 'fix', 'issue', 'problem', 'status', 'how', 'guide', 'doc', 'docs',
]);

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function uniq(arr: string[]): string[] {
  const seen = new Set<string>();
  return arr.filter((s) => {
    const k = s.toLowerCase();
    if (!s || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function cleanList(v: unknown, max: number): string[] {
  if (!Array.isArray(v)) return [];
  return uniq(
    v
      .filter((x): x is string => typeof x === 'string')
      .map((x) => x.trim())
      .filter((x) => x.length > 0 && x.length <= 60),
  ).slice(0, max);
}

/**
 * 不依赖 LLM 的兜底计划：Intl.Segmenter 分词 + 停用词过滤。
 */
export function fallbackPlan(query: string): SearchPlan {
  const keywords = extractKeywords(query);
  return {
    needSearch: true,
    standaloneQuery: query,
    keywords: keywords.length > 0 ? keywords : [query.trim()],
    expansions: [],
    issueKeys: uniq(query.match(ISSUE_KEY_RE) || []),
  };
}

function parsePlan(raw: string, query: string): SearchPlan | null {
  // 兼容模型用 ```json 包裹或在前后加说明文字的情况
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(match[0]);
  } catch {
    return null;
  }

  const standaloneQuery =
    typeof obj.standaloneQuery === 'string' && obj.standaloneQuery.trim() ? obj.standaloneQuery.trim() : query;
  const issueKeys = uniq([
    // 正则识别到的 key 一定保留，LLM 补充的 key 需符合格式
    ...(query.match(ISSUE_KEY_RE) || []),
    ...cleanList(obj.issueKeys, 5).filter((k) => /^[A-Z][A-Z0-9_]+-\d+$/.test(k)),
  ]);
  const isKey = (s: string) => issueKeys.some((k) => k.toLowerCase() === s.toLowerCase());
  // issue key 走精确直查，不作为全文关键词；意图类泛化词会把结果带偏，也剔除
  const keywords = cleanList(obj.keywords, 5).filter((k) => !isKey(k) && !INTENT_WORDS.has(k.toLowerCase()));
  const fallback = fallbackPlan(standaloneQuery);

  return {
    needSearch: obj.needSearch !== false,
    standaloneQuery,
    keywords:
      keywords.length > 0 || issueKeys.length > 0
        ? keywords
        : fallback.keywords.filter((k) => !INTENT_WORDS.has(k)),
    expansions: cleanList(obj.expansions, 5).filter(
      (e) => !isKey(e) && !keywords.some((k) => k.toLowerCase() === e.toLowerCase()),
    ),
    issueKeys,
  };
}

/**
 * 用 LLM 把对话改写成检索计划；失败或超时时退化为本地分词。
 * signal 为客户端断开信号，与固定的 10s 超时一起生效。
 */
export async function rewriteQuery(history: ChatTurn[], signal?: AbortSignal): Promise<SearchPlan> {
  const last = history[history.length - 1]?.content?.trim() || '';
  if (!last) return fallbackPlan(last);

  const transcript = history
    .slice(-HISTORY_TURNS)
    .map((m) => `${m.role === 'user' ? '用户' : '助手'}：${clip(m.content, HISTORY_CHARS_PER_TURN)}`)
    .join('\n');

  const timeout = AbortSignal.timeout(REWRITE_TIMEOUT_MS);
  const started = Date.now();
  try {
    const { text } = await generateText({
      model: chatModel,
      system: REWRITE_PROMPT,
      prompt: `对话历史：\n${transcript}\n\n请输出用户最后一个问题的检索计划 JSON。`,
      temperature: 0,
      maxOutputTokens: 400,
      abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const plan = parsePlan(text, last);
    if (plan) {
      console.log(`[Query] Rewritten in ${Date.now() - started}ms:`, JSON.stringify(plan));
      return plan;
    }
    console.warn('[Query] Unparseable rewrite output, falling back:', clip(text, 200));
  } catch (error) {
    console.warn(`[Query] Rewrite failed after ${Date.now() - started}ms, falling back:`, (error as Error).message);
  }
  return fallbackPlan(last);
}
