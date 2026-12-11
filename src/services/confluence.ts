import { fetchWithTimeout, htmlToText, sanitizeTerm } from './text';
import { scoreDocuments } from './rerank';
import type { SearchPlan, SearchResult } from './types';

// 每条召回查询返回的页面数
const RECALL_LIMIT = 15;
// 单路关键词召回条数：一个词单独成路，条目多取一些才能覆盖写法差异
const TERM_LIMIT = 15;
// 最多开几条单路召回
const MAX_TERM_ROUTES = 5;
// AND 查询最多组合的关键词数
const MAX_AND_TERMS = 3;
// 粗排后抓取正文的页面数
const FETCH_BODY_TOP_N = 5;
// 单页正文最大字符数（超出部分截断，重排时再切段挑选）
const MAX_BODY_CHARS = 30000;
const RRF_K = 60;

function getConfig(): { baseUrl: string; headers: HeadersInit } | null {
  // 去除末尾斜杠，避免拼接出 //rest/api 导致 401
  const baseUrl = process.env.CONFLUENCE_URL?.replace(/\/+$/, '');
  if (!baseUrl) {
    console.warn('[Confluence] CONFLUENCE_URL not configured');
    return null;
  }
  const headers: Record<string, string> = { Accept: 'application/json' };
  // 优先使用 Bearer PAT（私有化部署）。放在最前，避免残留的系统环境变量
  // CONFLUENCE_API_TOKEN/EMAIL 抢先走 Basic Auth 分支导致 401。
  if (process.env.CONFLUENCE_PAT) {
    headers.Authorization = `Bearer ${process.env.CONFLUENCE_PAT.trim()}`;
  } else if (process.env.CONFLUENCE_API_TOKEN && process.env.CONFLUENCE_EMAIL) {
    const credentials = Buffer.from(`${process.env.CONFLUENCE_EMAIL}:${process.env.CONFLUENCE_API_TOKEN}`).toString('base64');
    headers.Authorization = `Basic ${credentials}`;
  } else {
    console.warn('[Confluence] Credentials not configured');
    return null;
  }
  return { baseUrl, headers };
}

function cleanTitle(s: string): string {
  return htmlToText((s || '').replace(/@@@(end)?hl@@@/g, ''));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RawResult = any;

async function runCql(
  baseUrl: string,
  headers: HeadersInit,
  cql: string,
  label: string,
  limit = RECALL_LIMIT,
): Promise<RawResult[]> {
  const url = `${baseUrl}/rest/api/search?cql=${encodeURIComponent(cql)}&limit=${limit}&excerpt=highlight`;
  try {
    const res = await fetchWithTimeout(url, { headers });
    if (!res.ok) {
      const body = await res.text();
      console.error(`[Confluence] ${label} ${res.status} for CQL: ${cql}`, body.slice(0, 300));
      return [];
    }
    const data = await res.json();
    return data.results || [];
  } catch (error) {
    console.error(`[Confluence] ${label} failed for CQL: ${cql}`, (error as Error).message);
    return [];
  }
}

async function fetchBody(baseUrl: string, headers: HeadersInit, id: string): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(`${baseUrl}/rest/api/content/${encodeURIComponent(id)}?expand=body.storage`, { headers });
    if (!res.ok) {
      console.warn(`[Confluence] Body fetch ${res.status} for page ${id}`);
      return null;
    }
    const data = await res.json();
    const text = htmlToText(data.body?.storage?.value || '');
    return text.length > MAX_BODY_CHARS ? text.slice(0, MAX_BODY_CHARS) : text;
  } catch (error) {
    console.warn(`[Confluence] Body fetch failed for page ${id}:`, (error as Error).message);
    return null;
  }
}

/**
 * 多路召回 → RRF 融合 → 粗排 → 抓取前 N 篇正文。
 */
export async function searchConfluence(plan: SearchPlan): Promise<SearchResult[]> {
  const config = getConfig();
  if (!config) return [];
  const { baseUrl, headers } = config;

  const keywords = plan.keywords.map(sanitizeTerm).filter(Boolean);
  const expansions = plan.expansions.map(sanitizeTerm).filter(Boolean);
  const keys = plan.issueKeys.map(sanitizeTerm).filter(Boolean);
  if (keywords.length === 0 && keys.length === 0) return [];

  const scope = 'type in (page, blogpost)';
  // AND 组合词太多时极易归零，只取最重要的几个
  const core = keywords.slice(0, MAX_AND_TERMS);
  // 多路召回：精确（标题全命中）、中等（正文全命中）、宽松（任一词命中，含扩展词和 issue key）
  // 注意：title ~ "a b" 会被当成短语，必须拆成多个条件
  const queries: Array<{ label: string; cql: string; limit: number }> = [];
  if (core.length > 0) {
    queries.push({ label: 'title-and', cql: `${core.map((t) => `title ~ "${t}"`).join(' and ')} and ${scope}`, limit: RECALL_LIMIT });
    if (core.length > 1) {
      queries.push({ label: 'text-and', cql: `${core.map((t) => `text ~ "${t}"`).join(' and ')} and ${scope}`, limit: RECALL_LIMIT });
    }
  }
  const anyTerms = [...new Set([...keywords, ...expansions, ...keys])];
  // 逐词单独召回：扩展词（如 oom、ethernet）往往出现在标题完全不相关的页面上，
  // 只靠 OR 查询会被高频词的结果挤到后面。
  for (const term of anyTerms.slice(0, MAX_TERM_ROUTES)) {
    queries.push({ label: `term:${term}`, cql: `text ~ "${term}" and ${scope}`, limit: TERM_LIMIT });
  }
  if (anyTerms.length > 1 || keywords.length === 0) {
    queries.push({
      label: 'text-or',
      cql: `(${anyTerms.map((t) => `text ~ "${t}"`).join(' or ')}) and ${scope}`,
      limit: RECALL_LIMIT,
    });
  }

  const started = Date.now();
  const lists = await Promise.all(queries.map((q) => runCql(baseUrl, headers, q.cql, q.label, q.limit)));

  // RRF 融合：在多路查询中都排得靠前的页面得分更高
  const fused = new Map<string, { item: RawResult; rrf: number }>();
  lists.forEach((list) =>
    list.forEach((item, rank) => {
      const id = String(item.content?.id || item.id || item.url);
      const entry = fused.get(id);
      const add = 1 / (RRF_K + rank);
      if (entry) entry.rrf += add;
      else fused.set(id, { item, rrf: add });
    }),
  );

  const candidates: SearchResult[] = [...fused.entries()]
    .sort((a, b) => b[1].rrf - a[1].rrf)
    .map(([id, { item }], recallRank) => {
      const title = cleanTitle(item.title || item.content?.title);
      const space = item.resultGlobalContainer?.title;
      const modified = item.lastModified?.slice(0, 10);
      return {
        id,
        title,
        url: `${baseUrl}${item.content?._links?.webui || item.url}`,
        source: 'confluence' as const,
        content: cleanTitle(item.excerpt || '') || title,
        meta: [space && `Space: ${space}`, modified && `Last modified: ${modified}`].filter(Boolean).join(' | '),
        recallRank,
      };
    });

  // 粗排后只抓取前 N 篇的正文，其余保留摘要，控制请求量和延迟
  const coarse = scoreDocuments(plan, candidates);
  const order = candidates.map((_, i) => i).sort((a, b) => coarse[b] - coarse[a]);
  const top = order.slice(0, FETCH_BODY_TOP_N);
  const bodies = await Promise.all(top.map((i) => fetchBody(baseUrl, headers, candidates[i].id)));
  top.forEach((i, k) => {
    const body = bodies[k];
    if (body) candidates[i].content = body;
  });

  console.log(
    `[Confluence] ${candidates.length} candidates from ${queries.map((q, i) => `${q.label}=${lists[i].length}`).join(', ')}; ` +
      `bodies ${bodies.filter(Boolean).length}/${top.length}; ${Date.now() - started}ms`,
  );
  return candidates;
}
