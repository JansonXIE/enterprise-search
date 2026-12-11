/**
 * 带 TTL 的 LRU 缓存。
 *
 * 用于缓存外部系统（Confluence / Jira）的检索结果：多人问同一个问题时，
 * 只向这些系统扇出一次，避免并发一上来就把 wiki 打挂。
 *
 * 另外提供 getOrLoad：同一个 key 的并发未命中会合并成一次加载，
 * 避免多人同时提问时击穿缓存、把相同请求重复发一遍。
 */

export interface TtlLruCacheOptions {
  /** 最多保留多少条，超出后按 LRU 淘汰 */
  max?: number;
  /** 条目存活时间（毫秒） */
  ttlMs?: number;
  /** 取当前时间，测试可注入假时钟 */
  now?: () => number;
}

interface Entry<V> {
  value: V;
  expiresAt: number;
}

const DEFAULT_MAX = 200;
const DEFAULT_TTL_MS = 5 * 60 * 1000;

export class TtlLruCache<K, V> {
  private readonly max: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  // Map 保持插入顺序：每次访问把条目重新插入到队尾，队头即最久未使用
  private readonly entries = new Map<K, Entry<V>>();
  // 进行中的加载，用于合并同一 key 的并发请求
  private readonly pending = new Map<K, Promise<V>>();

  constructor(options: TtlLruCacheOptions = {}) {
    this.max = options.max ?? DEFAULT_MAX;
    if (!Number.isInteger(this.max) || this.max < 1) {
      throw new Error(`TtlLruCache max must be an integer >= 1, got ${this.max}`);
    }
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  /** 注意：缓存的值为 undefined 时等价于未命中 */
  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;

    this.entries.delete(key);
    if (entry.expiresAt <= this.now()) return undefined;

    this.entries.set(key, entry);
    return entry.value;
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  set(key: K, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
    this.evict();
  }

  delete(key: K): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.pending.clear();
  }

  /**
   * 命中直接返回；未命中时调用 loader 并写入缓存。
   * loader 失败不会写入缓存，错误原样抛给所有等待者，后续可以重试。
   */
  async getOrLoad(key: K, loader: () => Promise<V>): Promise<V> {
    const cached = this.get(key);
    if (cached !== undefined) return cached;

    const inflight = this.pending.get(key);
    if (inflight) return inflight;

    const task = (async () => {
      try {
        const value = await loader();
        this.set(key, value);
        return value;
      } finally {
        this.pending.delete(key);
      }
    })();

    this.pending.set(key, task);
    return task;
  }

  private evict(): void {
    // 先清掉过期的，再按 LRU 淘汰
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}

/**
 * 把一组检索词归一化成稳定的缓存 key：忽略顺序、大小写、首尾空格和重复项。
 * 用不可见字符做分隔符，避免 ['ab','c'] 和 ['a','bc'] 拼成同一个字符串。
 */
export function stableKey(parts: string[]): string {
  const seen = new Set<string>();
  for (const part of parts) {
    const normalized = part.trim().toLowerCase();
    if (normalized) seen.add(normalized);
  }
  return [...seen].sort().join('');
}

/** 检索计划中参与缓存 key 的字段 */
export interface SearchTerms {
  keywords: string[];
  issueKeys: string[];
  /** 结构化 JQL 过滤子句：同一批关键词配不同过滤条件必须分开缓存 */
  jiraJql?: string;
  /** 来源偏好：只影响重排，但重排结果也走同一个 key */
  prefer?: string;
}

/**
 * key 里保留几个核心关键词。
 * 实测同一条问题改写 5 次会出现 3 种关键词集合
 * （["CV1810C","音频通路"] / ["CV1810C","音频通路","配置"] / ["CV1810C","音频通路","音频"]），
 * 用的是完整集合做 key 的话命中率极低；前两位是稳定的，所以只取前两位。
 */
const KEY_TERMS = 2;

/**
 * 检索缓存的 key：最重要的几个关键词 + issue key + 结构化过滤条件。
 *
 * 刻意排除 expansions 和 standaloneQuery：它们由 LLM 改写生成，抖得更厉害
 * （实测同一个问题两次分别给出 "firmware flashing" 和 "firmware flash"，
 * temperature 0 也挡不住）。把它们放进 key，缓存几乎永远命中不了。
 *
 * 但 jiraJql / prefer 必须进 key：「谢剑醒未解决的」和「谢剑醒已解决的」关键词
 * 完全一样，过滤条件不同就是不同的问题，混用会把上一次的结果原样返回。
 *
 * 代价是：关键词更多的那次提问会复用关键词较少那次的重排结果。
 * 两者是同主题的检索，差别只在段落排序的细微末节；
 * 换来的是热门问题只打一次 Confluence / Jira。
 */
export function cacheKey(terms: SearchTerms): string {
  const filter = (terms.jiraJql || '').replace(/\s+/g, ' ').trim();
  return stableKey(
    [
      ...terms.keywords.slice(0, KEY_TERMS),
      ...terms.issueKeys,
      filter && `jql:${filter}`,
      terms.prefer && `prefer:${terms.prefer}`,
    ].filter((part): part is string => Boolean(part)),
  );
}
