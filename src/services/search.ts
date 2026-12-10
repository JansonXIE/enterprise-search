import { searchConfluence } from './confluence';
import { searchJira } from './jira';
import { rerank } from './rerank';
import { TtlLruCache, cacheKey } from '../lib/cache';
import { Semaphore } from '../lib/concurrency';
import type { RankedDocument, SearchPlan, SearchResult } from './types';

/**
 * 检索主流程：两个来源并行召回 → 统一段落级重排。
 *
 * 多人同时使用时有两处必须保护：
 * 1. 缓存。同一批检索词只向 Confluence / Jira 扇出一次，
 *    否则每个用户的每个问题都会把 wiki 重新打一遍。
 * 2. 背压。同一时刻在途的外部请求组数有上限，峰值时排队，
 *    排队过久则降级为「这个来源没有结果」，不让请求无限期挂住。
 */

// 召回结果的 TTL：正文可能被编辑，但短时间内复用没有明显害处
const CANDIDATE_TTL_MS = 5 * 60 * 1000;
// 单条召回结果可能带着几十篇文档正文（见 confluence.ts 的 MAX_BODY_CHARS），
// 条数不能太大，否则缓存自己就吃掉几百 MB
const CANDIDATE_CACHE_MAX = 32;
// 重排结果已按 12000 字符预算裁剪，可以多存一些
const RANKED_TTL_MS = 2 * 60 * 1000;
const RANKED_CACHE_MAX = 60;
// 在途的上游请求组数上限：Confluence 通常只有一个实例，不宜放开
const DEFAULT_UPSTREAM_CONCURRENCY = 8;
// 排队上限：超过就降级，避免请求一直堆到 maxDuration
const QUEUE_TIMEOUT_MS = 15000;

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const upstreamGate = new Semaphore(
  positiveInt(process.env.SEARCH_CONCURRENCY, DEFAULT_UPSTREAM_CONCURRENCY),
);

const confluenceCache = new TtlLruCache<string, SearchResult[]>({
  max: CANDIDATE_CACHE_MAX,
  ttlMs: CANDIDATE_TTL_MS,
});
const jiraCache = new TtlLruCache<string, SearchResult[]>({
  max: CANDIDATE_CACHE_MAX,
  ttlMs: CANDIDATE_TTL_MS,
});
const rankedCache = new TtlLruCache<string, RankedDocument[]>({
  max: RANKED_CACHE_MAX,
  ttlMs: RANKED_TTL_MS,
});

async function loadSource(
  name: string,
  cache: TtlLruCache<string, SearchResult[]>,
  plan: SearchPlan,
  search: (plan: SearchPlan) => Promise<SearchResult[]>,
): Promise<SearchResult[]> {
  const key = cacheKey(plan);
  try {
    const results = await cache.getOrLoad(key, () =>
      upstreamGate.run(() => search(plan), QUEUE_TIMEOUT_MS),
    );
    // 上游抖动导致的空结果不要缓存，否则一次故障会锁住五分钟
    if (results.length === 0) cache.delete(key);
    return results;
  } catch (error) {
    console.warn(`[Search] ${name} skipped:`, (error as Error).message);
    return [];
  }
}

export async function retrieve(plan: SearchPlan): Promise<RankedDocument[]> {
  const started = Date.now();
  const key = cacheKey(plan);
  // 关键词和 issue key 都为空的计划本来就不需要检索，也不该共用一个空 key
  if (!key) return [];

  const hit = rankedCache.get(key);
  if (hit) {
    console.log(`[Search] Cache hit: ${hit.length} docs in ${Date.now() - started}ms`);
    return hit;
  }

  // 同一个问题的并发请求合并成一次：既省上游调用，也省重排的 CPU
  const ranked = await rankedCache.getOrLoad(key, async () => {
    const [confluence, jira] = await Promise.all([
      loadSource('Confluence', confluenceCache, plan, searchConfluence),
      loadSource('Jira', jiraCache, plan, searchJira),
    ]);
    // 来源之间的 recallRank 是独立的，两边的第 1 名先验相同，由正文相关性决定最终顺序
    return rerank(plan, [...confluence, ...jira]);
  });

  console.log(
    `[Search] ${ranked.length} docs in ${Date.now() - started}ms (gate ${upstreamGate.running} running / ${upstreamGate.queued} queued)`,
  );
  console.log('[Search] Selected:', ranked.map((r) => `[${r.doc.source}] ${r.doc.title} (${r.score.toFixed(3)})`));
  return ranked;
}

/**
 * 把重排结果格式化为放进 system prompt 的上下文。
 */
export function formatContext(docs: RankedDocument[]): string {
  if (docs.length === 0) return 'No relevant documents found.';
  return docs
    .map(({ doc, passages }, i) =>
      [
        `[Document ${i + 1}] Source: ${doc.source.toUpperCase()}`,
        `Title: ${doc.title}`,
        `URL: ${doc.url}`,
        doc.meta && `Meta: ${doc.meta}`,
        `Content (most relevant excerpts${passages.length > 1 ? ', "…" separates non-adjacent parts' : ''}):`,
        passages.join('\n…\n'),
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n\n---\n\n');
}
