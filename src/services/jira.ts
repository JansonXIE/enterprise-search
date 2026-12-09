import { fetchWithTimeout, sanitizeTerm } from './text';
import type { SearchPlan, SearchResult } from './types';

// 每条召回查询返回的 issue 数
const RECALL_LIMIT = 10;
// AND 查询最多组合的关键词数
const MAX_AND_TERMS = 3;
// 送入重排的正文上限：描述 + 最近几条评论（重排时再按段落挑选）
const MAX_DESCRIPTION_CHARS = 6000;
const MAX_COMMENTS = 5;
const MAX_COMMENT_CHARS = 1500;
const RRF_K = 60;

const FIELDS = ['summary', 'description', 'status', 'resolution', 'priority', 'issuetype', 'assignee', 'project', 'updated', 'comment'];

function clean(text: string, limit: number): string {
  const cleaned = (text || '')
    // Jira wiki 标记中的颜色/代码块宏、内嵌图片对检索和阅读都是噪声
    .replace(/\{(color|code|noformat|panel)(:[^}]*)?\}/g, '')
    .replace(/![^!\s]+\.(png|jpe?g|gif|bmp|webp)(\|[^!]*)?!/gi, '[图片]')
    // {{等宽}} 标记只保留内容
    .replace(/\\?\{\{|\}\}/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}…` : cleaned;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RawIssue = any;

function toSearchResult(issue: RawIssue, baseUrl: string, recallRank: number): SearchResult {
  const fields = issue.fields || {};

  const meta = [
    fields.status?.name && `Status: ${fields.status.name}`,
    fields.resolution?.name && `Resolution: ${fields.resolution.name}`,
    fields.priority?.name && `Priority: ${fields.priority.name}`,
    fields.issuetype?.name && `Type: ${fields.issuetype.name}`,
    fields.assignee?.displayName && `Assignee: ${fields.assignee.displayName}`,
    fields.updated && `Updated: ${String(fields.updated).slice(0, 10)}`,
  ].filter(Boolean).join(' | ');

  const parts: string[] = [];
  if (fields.description) parts.push(`Description:\n${clean(fields.description, MAX_DESCRIPTION_CHARS)}`);

  // 评论里往往写着根因和最终结论，取最近几条，每条单独成段便于重排挑选
  const comments: RawIssue[] = fields.comment?.comments || [];
  for (const c of comments.slice(-MAX_COMMENTS)) {
    if (!c?.body) continue;
    const author = c.author?.displayName;
    const date = c.created ? String(c.created).slice(0, 10) : '';
    parts.push(`\nComment${author ? ` by ${author}` : ''}${date ? ` (${date})` : ''}:\n${clean(c.body, MAX_COMMENT_CHARS)}`);
  }

  return {
    id: issue.key,
    title: `${issue.key}: ${fields.summary || ''}`.trim(),
    url: `${baseUrl}/browse/${issue.key}`,
    source: 'jira',
    content: parts.join('\n') || fields.summary || '',
    meta,
    recallRank,
  };
}

/**
 * 多路并行召回 → RRF 融合。
 * Jira 10 不支持 ORDER BY relevance，单路结果只能按更新时间排序，
 * 所以靠多路融合 + 后续 BM25 重排来恢复相关性。
 */
export async function searchJira(plan: SearchPlan): Promise<SearchResult[]> {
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

  const runSearch = async (label: string, jql: string): Promise<RawIssue[]> => {
    try {
      const res = await fetchWithTimeout(`${baseUrl}/rest/api/2/search`, {
        method: 'POST',
        headers,
        // validateQuery=false：某个 issue key 不存在时不让整条查询失败
        body: JSON.stringify({ jql, maxResults: RECALL_LIMIT, fields: FIELDS, validateQuery: false }),
      });
      if (!res.ok) {
        const body = await res.text();
        console.error(`[Jira] ${label} ${res.status} for JQL: ${jql}`, body.slice(0, 300));
        return [];
      }
      const data = await res.json();
      return data.issues || [];
    } catch (error) {
      console.error(`[Jira] ${label} failed for JQL: ${jql}`, (error as Error).message);
      return [];
    }
  };

  const keys = plan.issueKeys.filter((k) => /^[A-Z][A-Z0-9_]+-\d+$/.test(k));
  const keywords = plan.keywords.map(sanitizeTerm).filter(Boolean);
  const expansions = plan.expansions.map(sanitizeTerm).filter(Boolean);
  const order = 'ORDER BY updated DESC';

  const queries: Array<{ label: string; jql: string }> = [];
  if (keys.length > 0) queries.push({ label: 'keys', jql: `key in (${keys.map((k) => `"${k}"`).join(', ')})` });
  // AND 组合词太多时极易归零，只取最重要的几个
  const core = keywords.slice(0, MAX_AND_TERMS);
  if (core.length > 0) {
    // 标题全命中：最精确
    queries.push({ label: 'summary-and', jql: `(${core.map((t) => `summary ~ "${t}"`).join(' AND ')}) ${order}` });
    // 全文全命中
    queries.push({ label: 'text-and', jql: `(${core.map((t) => `text ~ "${t}"`).join(' AND ')}) ${order}` });
  }
  const anyTerms = [...new Set([...keywords, ...expansions])];
  if (anyTerms.length > 1) {
    // 任一命中：召回最广，噪声也最大，靠后续重排过滤
    queries.push({ label: 'text-or', jql: `(${anyTerms.map((t) => `text ~ "${t}"`).join(' OR ')}) ${order}` });
  }
  if (queries.length === 0) return [];

  const started = Date.now();
  const lists = await Promise.all(queries.map((q) => runSearch(q.label, q.jql)));

  // RRF 融合；直接点名的 issue key 额外置顶
  const fused = new Map<string, { issue: RawIssue; score: number }>();
  lists.forEach((list, qi) => {
    const boost = queries[qi].label === 'keys' ? 1 : 0;
    list.forEach((issue, rank) => {
      const add = 1 / (RRF_K + rank) + boost;
      const entry = fused.get(issue.key);
      if (entry) entry.score += add;
      else fused.set(issue.key, { issue, score: add });
    });
  });

  const results = [...fused.values()]
    .sort((a, b) => b.score - a.score)
    .map(({ issue }, rank) => toSearchResult(issue, baseUrl, rank));

  console.log(
    `[Jira] ${results.length} candidates from ${queries.map((q, i) => `${q.label}=${lists[i].length}`).join(', ')}; ${Date.now() - started}ms`,
  );
  return results;
}
