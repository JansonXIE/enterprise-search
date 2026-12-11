import { fetchWithTimeout, sanitizeTerm, bm25Scores, tokenize } from './text';
import { buildQueryWeights } from './rerank';
import type { SearchPlan, SearchResult } from './types';

// 单路关键词召回深度。Jira 全文检索结果按 updated DESC 排序，稀有词（iperf3、oom）
// 命中的老单经常排在 10 名开外，取得太浅等于没有召回。
const TERM_LIMIT = 40;
// 结构化过滤（指派人/状态）单独成路时的条数
const JQL_LIMIT = 25;
// 组合查询的条数
const AND_LIMIT = 15;
// 最多开几条单路召回：再多就是并发与延时的浪费
const MAX_TERM_ROUTES = 6;
// AND 查询最多组合的关键词数
const MAX_AND_TERMS = 3;
// 深召回后真正拉正文的条数。
// 摘要里往往没有关键词（"iperf3" 只出现在描述的复现命令里），
// 只看摘要的话这类单会排在 20 名开外，必须放宽到能覆盖整批候选。
const HYDRATE_TOP = 40;
// 摘要词法分与多路融合分的权重：融合分衡量"这个词本身有多稀有"，
// 词法分衡量"标题里到底有没有这个词"，两者互补
const RECALL_LEXICAL_WEIGHT = 0.55;
// 送入重排的正文上限：描述 + 最近几条评论（重排时再按段落挑选）
const MAX_DESCRIPTION_CHARS = 6000;
const MAX_COMMENTS = 5;
const MAX_COMMENT_CHARS = 1500;
const RRF_K = 60;
// 结构化过滤命中的单置顶权重（低于「用户直接点名单号」的 1）
const JQL_PIN = 0.6;

// 召回阶段只要足够区分候选的字段，正文留到深召回再取
const RECALL_FIELDS = ['summary', 'status', 'assignee', 'updated'];
const FIELDS = [
  'summary',
  'description',
  'status',
  'resolution',
  'priority',
  'issuetype',
  'assignee',
  'project',
  'updated',
  'comment',
];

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

function toSearchResult(issue: RawIssue, baseUrl: string, recallRank: number, pin?: number): SearchResult {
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
    pin,
  };
}

/* -------------------------------------------------------------------------- */
/* 结构化过滤子句                                                              */
/* -------------------------------------------------------------------------- */

// 允许出现在过滤子句里的字段：都是「这个单属于谁/什么状态」这类结构化字段。
// 全文检索词（text/summary/description/comment）必须走 keywords，
// 否则多个条件 AND 在一起极易归零，而且用户想看的是主题而不是字面命中。
const JQL_ALLOWED_FIELDS = new Set([
  'assignee', 'reporter', 'creator', 'status', 'statuscategory', 'resolution',
  'project', 'issuetype', 'priority', 'labels', 'component', 'fixversion',
  'created', 'updated', 'due', 'key', 'parent', 'epic', 'sprint', 'watcher',
]);

/**
 * 校验并规整 LLM 给出的 JQL 过滤子句。
 * 只接受白名单字段构成的条件式，任何越界写法（全文条件、子查询、命令拼接）
 * 一律丢弃，宁可退化成纯关键词检索也不发出一个必然报错或跑偏的查询。
 */
export function sanitizeJqlFilter(raw: string | undefined): string | undefined {
  let s = (raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  // 排序由调用方统一拼，避免子句自带 ORDER BY 造成语法错误
  s = s.replace(/\border\s+by\b[\s\S]*$/i, '').trim();
  if (!s) return undefined;
  // 换行/分号是拼接注入的入口
  if (/[;\n\r]/.test(s)) return undefined;
  // 全文条件交给 keywords
  if (/\b(text|summary|description|comment|environment)\s*(~|!~)/i.test(s)) return undefined;
  // 括号与引号必须成对，否则拼出来的 JQL 一定报错
  if ((s.match(/\(/g)?.length || 0) !== (s.match(/\)/g)?.length || 0)) return undefined;
  if ((s.match(/"/g)?.length || 0) % 2 !== 0) return undefined;

  // 每个「标识符 + 比较符」都必须落在白名单里
  const matched = [...s.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*(?:!=|>=|<=|=|~|!~|>|<|\bin\b|\bnot\s+in\b|\bis\s+not\b|\bis\b)/gi)];
  if (matched.length === 0) return undefined;
  if (matched.some((m) => !JQL_ALLOWED_FIELDS.has(m[1].toLowerCase()))) return undefined;

  return s;
}

/* -------------------------------------------------------------------------- */
/* 召回路线                                                                    */
/* -------------------------------------------------------------------------- */

// 终态状态的原始名。这个实例把「完成」归到了「处理中」分类，
// statusCategory != Done 根本排除不掉已完成的单（谢剑醒名下 253 条里 84 条被判成"未完成"，
// 实际只有 26 条真正待处理），所以必须按状态名排除，与公司自有过滤器保持一致。
const CLOSED_STATUSES = (process.env.JIRA_CLOSED_STATUSES || 'Closed,Resolved,Done,REJECTED')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const UNRESOLVED_RE = /\bstatuscategory\s*!=\s*done\b|\bresolution\s*=\s*(unresolved|empty)\b/i;
const RESOLVED_RE = /\bstatuscategory\s*=\s*done\b|\bresolution\s*!=\s*(unresolved|empty)\b/i;

/**
 * 给「是否已完成」这类结构化条件补上实例特有的状态语义。
 */
export function withStatusSemantics(filter: string): string {
  const closed = `status in (${CLOSED_STATUSES.join(', ')})`;
  if (UNRESOLVED_RE.test(filter)) return `(${filter}) AND status not in (${CLOSED_STATUSES.join(', ')})`;
  if (RESOLVED_RE.test(filter)) return `(${filter}) OR ${closed}`;
  return filter;
}

export interface JiraRoute {
  label: string;
  jql: string;
  limit: number;
  /** 该路线结果的可信度权重，用于跨路线融合 */
  weight: number;
  /** 命中该路线的单置顶权重 */
  pin: number;
}

/**
 * 把检索计划展开成多条 JQL。多路并行召回 → 融合，
 * 是因为 Jira 不支持 ORDER BY relevance，单路结果只能按更新时间排序，
 * 深召回 + 本地相关性打分是唯一能把老单捞回来的办法。
 */
export function buildJiraRoutes(plan: SearchPlan): JiraRoute[] {
  const keys = plan.issueKeys.filter((k) => /^[A-Z][A-Z0-9_]+-\d+$/.test(k));
  const keywords = plan.keywords.map(sanitizeTerm).filter(Boolean);
  const expansions = plan.expansions.map(sanitizeTerm).filter(Boolean);
  const filter = sanitizeJqlFilter(plan.jiraJql);
  const scoped = filter ? withStatusSemantics(filter) : undefined;
  const order = 'ORDER BY updated DESC';

  const routes: JiraRoute[] = [];
  if (keys.length > 0) {
    routes.push({
      label: 'keys',
      jql: `key in (${keys.map((k) => `"${k}"`).join(', ')})`,
      limit: keys.length,
      weight: 3,
      pin: 1,
    });
  }

  const anyTerms = [...new Set([...keywords, ...expansions])];
  // 结构化过滤：这些单本身就是用户要的那一批（如「谢剑醒未解决的」），置顶
  if (scoped) {
    routes.push({ label: 'jql', jql: `(${scoped}) ${order}`, limit: JQL_LIMIT, weight: 1.5, pin: JQL_PIN });
    if (anyTerms.length > 0) {
      routes.push({
        label: 'jql-text',
        jql: `(${scoped}) AND (${anyTerms.map((t) => `text ~ "${t}"`).join(' OR ')}) ${order}`,
        limit: JQL_LIMIT,
        weight: 1.8,
        pin: JQL_PIN,
      });
    }
  }

  // AND 组合词太多时极易归零，只取最重要的几个
  const core = keywords.slice(0, MAX_AND_TERMS);
  if (core.length > 1) {
    // 标题全命中：最精确
    routes.push({ label: 'summary-and', jql: `(${core.map((t) => `summary ~ "${t}"`).join(' AND ')}) ${order}`, limit: AND_LIMIT, weight: 2.5, pin: 0 });
    // 全文全命中
    routes.push({ label: 'text-and', jql: `(${core.map((t) => `text ~ "${t}"`).join(' AND ')}) ${order}`, limit: AND_LIMIT, weight: 2.5, pin: 0 });
  }

  // 逐词单独召回：稀有词（iperf3、oom）命中总量小，必须单开一路才不会被
  // 大词（内存泄露这种上百条的结果）在 OR 查询里挤掉
  const keywordSet = new Set(keywords);
  for (const term of anyTerms.slice(0, MAX_TERM_ROUTES)) {
    routes.push({
      label: `term:${term}`,
      jql: `text ~ "${term}" ${order}`,
      limit: TERM_LIMIT,
      weight: keywordSet.has(term) ? 2 : 1,
      pin: 0,
    });
  }

  if (anyTerms.length > 1) {
    // 任一命中：召回最广，噪声也最大，靠后续重排过滤
    routes.push({
      label: 'text-or',
      jql: `(${anyTerms.map((t) => `text ~ "${t}"`).join(' OR ')}) ${order}`,
      limit: JQL_LIMIT,
      weight: 1,
      pin: 0,
    });
  }

  return routes;
}

export interface JiraList {
  route: JiraRoute;
  /** JQL 命中总数，用于衡量该词的稀有度 */
  total: number;
  issues: RawIssue[];
}

/**
 * 跨召回路线融合。
 * 单纯的 RRF 会让「命中常见词的新单」压过「命中稀有词的老单」，
 * 所以按词的稀有度 1/log(total) 加权：命中 iperf3（44 条）比命中
 * 内存泄露（141 条）更能说明这条结果就是用户要找的。
 */
export function fuseJiraLists(lists: JiraList[]): Array<{ issue: RawIssue; score: number; pin: number }> {
  const fused = new Map<string, { issue: RawIssue; score: number; pin: number }>();
  for (const { route, total, issues } of lists) {
    const rarity = route.weight / Math.log(2 + Math.max(total, issues.length));
    issues.forEach((issue, rank) => {
      const add = rarity + 1 / (RRF_K + rank);
      const entry = fused.get(issue.key);
      if (entry) {
        entry.score += add;
        entry.pin = Math.max(entry.pin, route.pin);
      } else {
        fused.set(issue.key, { issue, score: add, pin: route.pin });
      }
    });
  }
  return [...fused.values()].sort((a, b) => b.score - a.score);
}

/* -------------------------------------------------------------------------- */
/* 取正文                                                                      */
/* -------------------------------------------------------------------------- */

interface JiraClient {
  baseUrl: string;
  headers: HeadersInit;
}

function getClient(): JiraClient | null {
  const baseUrl = process.env.JIRA_URL?.replace(/\/+$/, '');
  const pat = process.env.JIRA_PAT?.trim();
  if (!baseUrl || !pat) {
    console.warn('[Jira] JIRA_URL / JIRA_PAT not configured');
    return null;
  }
  // Jira Server/Data Center 的 Personal Access Token 走 Bearer 头
  return {
    baseUrl,
    headers: {
      Authorization: `Bearer ${pat}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
  };
}

/** 执行一次 JQL，返回命中总数与 issue 列表；单条失败不影响其它路线。 */
async function runJql(
  client: JiraClient,
  label: string,
  jql: string,
  limit: number,
  fields: string[],
): Promise<{ total: number; issues: RawIssue[] }> {
  if (limit <= 0) return { total: 0, issues: [] };
  try {
    const res = await fetchWithTimeout(`${client.baseUrl}/rest/api/2/search`, {
      method: 'POST',
      headers: client.headers,
      // validateQuery=false：某个 issue key 不存在时不让整条查询失败
      body: JSON.stringify({ jql, maxResults: limit, fields, validateQuery: false }),
    });
    if (!res.ok) {
      const body = await res.text();
      console.error(`[Jira] ${label} ${res.status} for JQL: ${jql}`, body.slice(0, 300));
      return { total: 0, issues: [] };
    }
    const data = await res.json();
    return { total: Number(data.total) || 0, issues: data.issues || [] };
  } catch (error) {
    console.error(`[Jira] ${label} failed for JQL: ${jql}`, (error as Error).message);
    return { total: 0, issues: [] };
  }
}

export async function searchJira(plan: SearchPlan): Promise<SearchResult[]> {
  const client = getClient();
  if (!client) return [];

  const routes = buildJiraRoutes(plan);
  if (routes.length === 0) return [];

  const started = Date.now();
  // 第一段：只取摘要级字段，尽量深地召回候选
  const lists = await Promise.all(
    routes.map(async (route) => ({
      route,
      ...(await runJql(client, route.label, route.jql, route.limit, RECALL_FIELDS)),
    })),
  );

  const fused = fuseJiraLists(lists);
  if (fused.length === 0) return [];

  // 融合分只反映「命中哪个词、排第几」，摘要里的字面匹配是另一路信号：
  // 命中常见词但标题完全无关的单会被排到后面，稀有词命中且标题对得上的排到前面。
  const weights = buildQueryWeights(plan);
  const lexical = bm25Scores(
    weights,
    fused.map(({ issue }) => tokenize(`${issue.fields?.summary || ''} ${issue.key}`)),
  );
  const maxLexical = Math.max(...lexical, 0) || 1;
  const maxFused = Math.max(...fused.map((f) => f.score), 0) || 1;
  const ranked = fused
    .map((entry, i) => ({
      ...entry,
      score:
        (1 - RECALL_LEXICAL_WEIGHT) * (entry.score / maxFused) +
        RECALL_LEXICAL_WEIGHT * (lexical[i] / maxLexical) +
        entry.pin,
    }))
    .sort((a, b) => b.score - a.score);

  // 第二段：只给最有希望的候选补正文，其余直接丢弃
  const top = ranked.slice(0, HYDRATE_TOP);
  const hydrated = await runJql(
    client,
    'hydrate',
    `key in (${top.map(({ issue }) => `"${issue.key}"`).join(', ')})`,
    top.length,
    FIELDS,
  );
  const fullText = new Map(hydrated.issues.map((issue: RawIssue) => [issue.key, issue]));

  const results = top.map((entry, rank) => {
    const issue = fullText.get(entry.issue.key) || entry.issue;
    return toSearchResult(issue, client.baseUrl, rank, entry.pin || undefined);
  });

  console.log(
    `[Jira] ${results.length}/${fused.length} candidates from ${lists
      .map((l) => `${l.route.label}=${l.issues.length}/${l.total}`)
      .join(', ')}; ${Date.now() - started}ms`,
  );
  return results;
}
