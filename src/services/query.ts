import { generateText } from 'ai';
import { chatModel } from './llm';
import { expandSynonyms, extractKeywords, extractPhrases } from './text';
import { sanitizeJqlFilter } from './jira';
import type { SearchPlan, Source } from './types';

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

// 改写只需要最近几轮上下文来补全指代
const HISTORY_TURNS = 6;
const HISTORY_CHARS_PER_TURN = 600;
const REWRITE_TIMEOUT_MS = 10000;
// 上游大模型偶发 invalid_params（实测首次调用约 1/4 概率），重试一次的代价远低于退化成粗分词
const REWRITE_ATTEMPTS = 3;

const ISSUE_KEY_RE = /\b[A-Z][A-Z0-9_]+-\d+\b/g;

const REWRITE_PROMPT = `你是企业内部知识检索系统的查询改写模块。检索后端是 Confluence（wiki）和 Jira（issue），它们不理解自然语言：Confluence 只支持关键词，Jira 支持关键词和 JQL。
根据对话历史，把用户最后一个问题改写成检索计划，只输出一个 JSON 对象，不要输出任何其他内容：
{
  "needSearch": boolean,        // 寒暄、致谢、仅针对上文回答的总结/翻译/改写等无需检索时为 false
  "standaloneQuery": string,    // 补全代词和省略后、脱离上下文也能理解的完整问题，语言与用户一致
  "keywords": string[],         // 1~4 个核心检索词：描述“主题”的实体名、产品/模块名、术语、报错信息；按重要性排序
  "expansions": string[],       // 0~5 个扩展词：同义词、中英文对照、缩写与全称，用于扩大召回
  "issueKeys": string[],        // 问题或上下文中明确指向的 Jira issue key，如 "ABC-123"
  "jiraJql": string             // 可选。结构化过滤条件，用 JQL 写；没有结构化约束时省略或填空串
}
要求：
- keywords 只放主题词，不要放表达意图的泛化词（如“搜索、查找、未解决、已解决、待处理、解决、方案、方法、问题、原因、报错、失败、步骤、流程、文档、状态、进展、jira、wiki”），这类词几乎每篇文档都有，会让检索结果偏离主题；
- 若问题指向某个 Jira issue，把 key 放进 issueKeys，keywords 填该 issue 的主题词（可从上下文中获取）；
- 保留专有名词、型号、版本号、错误码的原样写法；每个词尽量短（一个概念一个词），不要整句。
- jiraJql 只在问题包含“谁负责/什么状态/哪个项目/什么类型/什么时间”这类结构化约束时才填，只写过滤条件，不要写 ORDER BY，也不要用 text~/summary~/description~ 做全文匹配（主题词一律放 keywords）。可用字段：assignee、reporter、creator、status、statusCategory、resolution、project、issuetype、priority、labels、component、created、updated、due、key。
- jiraJql 里的人名、项目名照抄用户写法并加双引号；状态值必须用 Jira 原始英文名（To Do、In Progress、Closed、Done），不要用界面上显示的中文名，否则 JQL 会直接报错。示例：
  · “搜索谢剑醒未解决的 jira 单” → jiraJql: "assignee = \\"谢剑醒\\" AND statusCategory != Done"
  · “CV184XSDK 项目里我负责的 bug” → jiraJql: "project = CV184XSDK AND assignee = currentUser() AND issuetype = 故障"
  · “最近一周新建的以太网问题” → jiraJql: "created >= -7d"
  · “以太网 iperf3 内存泄露相关的 jira”（没有结构化约束）→ 不填 jiraJql`;

// 表达意图、几乎每篇文档都有的泛化词：不适合作为核心检索词
const INTENT_WORDS = new Set([
  '解决', '解决方案', '方案', '方法', '办法', '问题', '原因', '步骤', '流程', '文档', '资料',
  '状态', '进展', '进度', '情况', '处理', '使用', '用法', '教程', '指南', '详情', '信息',
  '搜索', '搜', '查找', '查询', '查', '找', '列出', '汇总', '整理', '帮我', '帮忙', '看看',
  '未解决', '已解决', '待处理', '处理中', '未关闭', '已关闭', '打开', '进行中',
  'jira', 'wiki', 'confluence', '单', '工单', '问题单', '故障单', '需求单', '列表', '所有', '全部',
  'solution', 'solve', 'fix', 'issue', 'issues', 'problem', 'status', 'how', 'guide', 'doc', 'docs',
  'search', 'find', 'list', 'all', 'open', 'unresolved', 'ticket', 'tickets', 'jql',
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
 * 用户点名要查的来源。Jira 单的正文通常远短于 wiki 页面，
 * 不显式偏向的话「搜 jira 单」的问题会被一堆 wiki 页面占满上下文。
 */
export function preferSource(text: string): Source | undefined {
  if (/jira|jql|工单|问题单|故障单/i.test(text)) return 'jira';
  if (/wiki|confluence|conflu|文档|知识库/i.test(text)) return 'confluence';
  return undefined;
}

/**
 * 不依赖 LLM 的兜底计划：Intl.Segmenter 分词 + 停用词过滤。
 * 状态类约束用规则兜住，LLM 改写失败时「未解决的单」仍能被过滤出来。
 */
export function fallbackPlan(query: string): SearchPlan {
  const words = extractKeywords(query, 8).filter((k) => !INTENT_WORDS.has(k.toLowerCase()));
  // 分词切不出词（中文人名会被切成单字）时改按中文串取词，否则整句会被当成一个检索词
  const keywords = words.length > 0 ? words : extractPhrases(query);
  const clauses: string[] = [];
  if (/未解决|待处理|未关闭|未完成|没解决|还没解|unresolved|open\b/i.test(query)) clauses.push('statusCategory != Done');
  return {
    needSearch: true,
    standaloneQuery: query,
    keywords: keywords.length > 0 ? keywords : [query.trim()],
    expansions: [],
    issueKeys: uniq(query.match(ISSUE_KEY_RE) || []),
    jiraJql: clauses.length > 0 ? clauses.join(' AND ') : undefined,
    prefer: preferSource(query),
  };
}

/**
 * 解析 LLM 的改写结果。除了解析，还承担两道兜底：
 * 1. 意图词、issue key、违规 JQL 一律剔除，避免带偏检索或让查询报错；
 * 2. 关键词自动补中英/近义扩展词（内存泄露 → oom），
 *    否则 Jira/wiki 里写成另一种语言的那批单永远召回不到。
 */
export function parseSearchPlan(raw: string, query: string): SearchPlan | null {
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
  const finalKeywords =
    keywords.length > 0 || issueKeys.length > 0
      ? keywords
      : fallback.keywords.filter((k) => !INTENT_WORDS.has(k));

  const expansions = cleanList(obj.expansions, 5).filter(
    (e) => !isKey(e) && !finalKeywords.some((k) => k.toLowerCase() === e.toLowerCase()),
  );
  // 同义/中英对照补在 LLM 给的扩展词后面，去重后统一截断
  const merged = uniq([...expansions, ...expandSynonyms(finalKeywords)]).slice(0, 8);

  const jqlRaw = typeof obj.jiraJql === 'string' ? obj.jiraJql : '';
  const jiraJql = sanitizeJqlFilter(jqlRaw) ?? fallback.jiraJql;

  return {
    needSearch: obj.needSearch !== false,
    standaloneQuery,
    keywords: finalKeywords,
    expansions: merged,
    issueKeys,
    jiraJql,
    // 来源偏好以用户原话为准（改写后的表述可能把 "jira" 丢掉）
    prefer: preferSource(query) ?? fallback.prefer,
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
  // 改写失败会让整轮退化成粗分词（"解决"、"jira" 都成了检索词），
  // 代价远大于重试一次，所以对偶发错误重试，但不再叠加等待时间。
  for (let attempt = 1; attempt <= REWRITE_ATTEMPTS; attempt++) {
    try {
      const { text } = await generateText({
        model: chatModel,
        system: REWRITE_PROMPT,
        prompt: `对话历史：\n${transcript}\n\n请输出用户最后一个问题的检索计划 JSON。`,
        temperature: 0,
        maxOutputTokens: 500,
        abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const plan = parseSearchPlan(text, last);
      if (plan) {
        console.log(`[Query] Rewritten in ${Date.now() - started}ms:`, JSON.stringify(plan));
        return plan;
      }
      console.warn('[Query] Unparseable rewrite output, falling back:', clip(text, 200));
      break;
    } catch (error) {
      const message = (error as Error).message;
      if (signal?.aborted || attempt >= REWRITE_ATTEMPTS) {
        console.warn(`[Query] Rewrite failed after ${Date.now() - started}ms, falling back:`, message);
        break;
      }
      console.warn(`[Query] Rewrite attempt ${attempt} failed (${message}), retrying`);
    }
  }
  return fallbackPlan(last);
}
