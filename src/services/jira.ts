import { SearchResult } from './types';

// Jira 单次搜索最多返回的 issue 数
const MAX_RESULTS = 5;
// 拼进 JQL 的检索词上限，避免 AND 组合太多词导致命中为空
const MAX_TERMS = 6;
// 描述截断长度，防止单个 issue 占满上下文
const MAX_DESCRIPTION_CHARS = 800;
// 最新评论截断长度
const MAX_COMMENT_CHARS = 400;

// 这些词出现在问题里时几乎不携带检索信息，拼进 JQL 只会把结果筛成 0
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'of', 'to', 'in', 'on',
  'at', 'for', 'and', 'or', 'not', 'with', 'how', 'what', 'where', 'when', 'why',
  'which', 'who', 'do', 'does', 'did', 'can', 'could', 'should', 'would', 'it', 'this',
  'that', 'please', 'tell', 'me', 'about',
  '的', '了', '是', '在', '和', '与', '或', '有', '吗', '呢', '吧', '请', '问', '请问',
  '如何', '怎么', '怎样', '怎么样', '什么', '为什么', '哪里', '哪儿', '哪个', '哪些',
  '是否', '可以', '能否', '一下', '介绍', '说明', '告诉', '我', '我们',
]);

/**
 * 剔除控制字符。Jira 会直接拒绝含控制字符的 JQL
 * （报错 "U+0008 必须转义"），所以先按码点过滤。
 */
function stripControlChars(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  return out;
}

/**
 * JQL 字符串字面量的转义：反斜杠和双引号必须转义。
 */
function escapeJql(text: string): string {
  return stripControlChars(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"').trim();
}

/**
 * 把自然语言问题切成 JQL 检索词。
 * Jira 的 text 查询对中文不做分词，所以英文按空白/标点切，中文片段整体保留。
 */
function extractTerms(query: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];

  for (const token of query.split(/[\s,.;:!?/\\|()[\]{}"'、，。；：！？【】（）]+/)) {
    const term = token.trim();
    // 单字符的词（含单个汉字）检索价值低，且会让 AND 组合迅速归零
    if (term.length < 2) continue;
    const lower = term.toLowerCase();
    if (STOP_WORDS.has(lower)) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    terms.push(term);
    if (terms.length >= MAX_TERMS) break;
  }

  // 全是停用词时，退化为用原问题检索
  return terms.length > 0 ? terms : [query.trim()];
}

/**
 * 从问题里识别 issue key（如 CV184XSDK-220），用于精确直查。
 */
function extractIssueKeys(query: string): string[] {
  const matches = query.match(/\b[A-Z][A-Z0-9_]+-\d+\b/g) || [];
  return [...new Set(matches)];
}

function truncate(text: string, limit: number): string {
  const cleaned = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}…` : cleaned;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toSearchResult(issue: any, baseUrl: string): SearchResult {
  const fields = issue.fields || {};
  const parts: string[] = [];

  const meta = [
    fields.status?.name && `Status: ${fields.status.name}`,
    fields.priority?.name && `Priority: ${fields.priority.name}`,
    fields.issuetype?.name && `Type: ${fields.issuetype.name}`,
    fields.assignee?.displayName && `Assignee: ${fields.assignee.displayName}`,
    fields.project?.key && `Project: ${fields.project.key}`,
  ].filter(Boolean);
  if (meta.length > 0) parts.push(meta.join(' | '));

  if (fields.description) {
    parts.push(`Description:\n${truncate(fields.description, MAX_DESCRIPTION_CHARS)}`);
  }

  // 评论里往往写着最终结论，取最新一条补进上下文
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const comments: any[] = fields.comment?.comments || [];
  if (comments.length > 0) {
    const latest = comments[comments.length - 1];
    const body = latest?.body;
    if (body) {
      const author = latest.author?.displayName;
      parts.push(`Latest comment${author ? ` (${author})` : ''}:\n${truncate(body, MAX_COMMENT_CHARS)}`);
    }
  }

  return {
    id: issue.key,
    title: `${issue.key}: ${fields.summary || ''}`.trim(),
    url: `${baseUrl}/browse/${issue.key}`,
    content: parts.join('\n') || fields.summary || '',
    source: 'jira',
  };
}

export async function searchJira(query: string): Promise<SearchResult[]> {
  const baseUrl = process.env.JIRA_URL?.replace(/\/+$/, '');
  const pat = process.env.JIRA_PAT?.trim();
  if (!baseUrl || !pat) {
    console.warn('[Jira] JIRA_URL / JIRA_PAT not configured');
    return [];
  }

  // Jira Server/Data Center 的 Personal Access Token 走 Bearer 头
  const headers: HeadersInit = {
    Authorization: `Bearer ${pat}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const runSearch = async (jql: string): Promise<any[]> => {
    try {
      const res = await fetch(`${baseUrl}/rest/api/2/search`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jql,
          maxResults: MAX_RESULTS,
          // 显式列出字段，避免默认返回的大字段拖慢响应
          fields: ['summary', 'description', 'status', 'priority', 'issuetype', 'assignee', 'project', 'comment'],
        }),
      });

      if (!res.ok) {
        const body = await res.text();
        console.error(`[Jira] ${res.status} for JQL: ${jql}`, body.slice(0, 300));
        return [];
      }

      const data = await res.json();
      return data.issues || [];
    } catch (error) {
      console.error('[Jira] Search failed:', error);
      return [];
    }
  };

  const keys = extractIssueKeys(query);
  const terms = extractTerms(query);
  const safeQuery = escapeJql(query);

  // 按「精确 → 宽松」的顺序构造候选查询，命中足够就提前停止，避免多余请求。
  // 注意：Jira 10 不支持 ORDER BY relevance，只能按更新时间排序。
  const candidates: string[] = [];
  if (keys.length > 0) {
    candidates.push(`key in (${keys.map((k) => `"${escapeJql(k)}"`).join(', ')})`);
  }
  if (terms.length > 1) {
    // 多词：先要求全部命中（精确），再退化为任一命中（宽松）
    candidates.push(`(${terms.map((t) => `text ~ "${escapeJql(t)}"`).join(' AND ')}) ORDER BY updated DESC`);
  }
  candidates.push(`text ~ "${safeQuery}" ORDER BY updated DESC`);
  if (terms.length > 1) {
    candidates.push(`(${terms.map((t) => `text ~ "${escapeJql(t)}"`).join(' OR ')}) ORDER BY updated DESC`);
  } else if (terms.length === 1 && terms[0] !== query.trim()) {
    candidates.push(`text ~ "${escapeJql(terms[0])}" ORDER BY updated DESC`);
  }

  const collected = new Map<string, SearchResult>();
  for (const jql of candidates) {
    const issues = await runSearch(jql);
    for (const issue of issues) {
      if (!collected.has(issue.key)) collected.set(issue.key, toSearchResult(issue, baseUrl));
      if (collected.size >= MAX_RESULTS) break;
    }
    // 已经有 3 条就够 LLM 用了，不再执行更宽松（噪声更大）的查询
    if (collected.size >= 3) break;
  }

  const results = [...collected.values()].slice(0, MAX_RESULTS);
  console.log(`[Jira] Found ${results.length} results for "${query}" (keys: ${results.map((r) => r.id).join(', ') || 'none'})`);
  return results;
}
