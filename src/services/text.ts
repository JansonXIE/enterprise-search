/**
 * 文本处理工具：分词、停用词、HTML 清洗、切段、BM25。
 * 中文分词使用 Node 内置的 Intl.Segmenter（ICU 词典），无需额外依赖。
 */

// 问题里常见、几乎不携带检索信息的词
export const STOP_WORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'of', 'to', 'in', 'on',
  'at', 'for', 'and', 'or', 'not', 'with', 'how', 'what', 'where', 'when', 'why',
  'which', 'who', 'do', 'does', 'did', 'can', 'could', 'should', 'would', 'it', 'this',
  'that', 'please', 'tell', 'me', 'about', 'i', 'we', 'you', 'my', 'our', 'there', 'any',
  '的', '了', '是', '在', '和', '与', '或', '有', '吗', '呢', '吧', '啊', '请', '问', '请问',
  '如何', '怎么', '怎样', '怎么样', '什么', '为什么', '哪里', '哪儿', '哪个', '哪些',
  '是否', '可以', '能否', '能', '会', '要', '需要', '一下', '介绍', '说明', '告诉', '我', '我们',
  '你', '他', '她', '它', '这', '那', '这个', '那个', '一个', '有没有', '是不是', '目前', '现在',
  '相关', '关于', '对于', '以及', '还是', '就', '都', '也', '把', '被', '给', '让',
  '中', '上', '下', '里', '时', '后', '前', '到', '从', '对', '为', '等',
]);

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

/**
 * 分词：返回去掉停用词、转小写后的词序列（保留重复，供 BM25 计算词频）。
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const { segment, isWordLike } of segmenter.segment(text || '')) {
    if (!isWordLike) continue;
    const t = segment.toLowerCase();
    if (STOP_WORDS.has(t)) continue;
    tokens.push(t);
  }
  return tokens;
}

/**
 * 从自然语言问题里提取去重后的检索关键词（LLM 改写失败时的兜底方案）。
 * 单个汉字/字母检索价值低，过滤掉。
 */
export function extractKeywords(text: string, max = 6): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tokenize(text)) {
    if (t.length < 2 || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

// 兜底时先剥掉的词：停用词 + 表达意图的泛化词（与 query.ts 的 INTENT_WORDS 同源）
const FILLER_WORDS = [
  '帮我', '帮忙', '搜索', '查找', '查询', '看看', '列出', '汇总', '整理',
  '未解决', '已解决', '待处理', '处理中', '未关闭', '已关闭', '进行中',
  '问题单', '故障单', '需求单', '工单', '问题', '相关', '的',
];

/**
 * 兜底关键词：按「中文串 / 英文词」直接切。
 * Intl.Segmenter 会把中文人名（谢剑醒）切成单字，再按「长度≥2」过滤就什么都不剩，
 * 所以拿不到分词结果时改按整段中文串取词，先剥掉意图词和虚词。
 */
export function extractPhrases(text: string, max = 4): string[] {
  let rest = text || '';
  for (const w of [...FILLER_WORDS].sort((a, b) => b.length - a.length)) {
    rest = rest.split(w).join(' ');
  }
  const out: string[] = [];
  for (const seg of rest.match(/[一-龥]{2,}|[A-Za-z][A-Za-z0-9_]{2,}/g) || []) {
    const t = seg.trim();
    if (t.length < 2 || STOP_WORDS.has(t.toLowerCase())) continue;
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * 中英/近义写法对照。Jira 和 wiki 里同一个问题常被写成不同语言或缩写
 * （内存泄露 / 内存泄漏 / oom / memory leak），只按原词检索会漏掉大量单子。
 * 每组内的词互为扩展，命中任一个就把同组其余词补进扩展词。
 * 组内顺序即优先级：跨语言的写法排在同语言近义词前面，因为召回丢失
 * 绝大多数发生在跨语言这一层，而「泄露/泄漏」这种字面变体几乎总能互相命中。
 */
const SYNONYM_GROUPS: readonly string[][] = [
  ['内存泄露', 'oom', 'memory leak', 'memleak', '内存泄漏', '内存溢出'],
  ['内存', 'memory', 'mem'],
  ['泄露', 'leak'],
  ['泄漏', 'leak'],
  ['以太网', 'ethernet', '网口', 'phy'],
  ['带宽', 'bandwidth', 'throughput', 'iperf', 'iperf3'],
  ['死锁', 'deadlock'],
  ['崩溃', 'crash', 'panic'],
  ['重启', 'reboot', 'reset', '复位'],
  ['烧录', '烧写', 'flash', 'burn'],
  ['编译', 'compile', 'build'],
  ['超时', 'timeout'],
  ['卡死', '卡住', '阻塞', 'hang', 'stuck'],
  ['丢包', 'packet loss', 'drop'],
  ['性能', 'performance', 'perf'],
];

/**
 * 给检索词补上同义/中英对照的扩展词，去重并保持与输入无重叠。
 * 按词轮转取（每个关键词各出一个），避免第一个词的近义词把名额占满，
 * 导致后面关键词的英文写法一个都进不来。
 */
export function expandSynonyms(terms: string[], max = 8): string[] {
  const seen = new Set(terms.map((t) => t.trim().toLowerCase()).filter(Boolean));
  const buckets: string[][] = [];
  for (const term of terms) {
    const key = term.trim().toLowerCase();
    if (!key) continue;
    const bucket: string[] = [];
    for (const group of SYNONYM_GROUPS) {
      if (!group.some((g) => g.toLowerCase() === key)) continue;
      for (const g of group) {
        const lower = g.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        bucket.push(g);
      }
    }
    if (bucket.length > 0) buckets.push(bucket);
  }

  const out: string[] = [];
  for (let round = 0; out.length < max; round++) {
    let added = false;
    for (const bucket of buckets) {
      if (round >= bucket.length) continue;
      out.push(bucket[round]);
      added = true;
      if (out.length >= max) break;
    }
    if (!added) break;
  }
  return out;
}

/**
 * 英文/型号前缀匹配：iperf3 ↔ iperf、cv180x181x ↔ cv180x。
 * Jira 的全文检索能匹配到，本地 BM25 只做精确匹配就会把这类单子排到最后，
 * 所以对长度 ≥4 的拉丁词放宽成前缀匹配（只认一个方向、长度差 ≤3）。
 */
function prefixMatch(term: string, token: string): boolean {
  const t = term.replace(/^_+|_+$/g, '');
  const k = token.replace(/^_+|_+$/g, '');
  if (t.length < 4 || k.length < 4) return false;
  if (!/^[a-z0-9]+$/.test(t) || !/^[a-z0-9]+$/.test(k)) return false;
  const [short, long] = t.length <= k.length ? [t, k] : [k, t];
  return long.startsWith(short) && long.length - short.length <= 3;
}

const ENTITIES: Record<string, string> = {
  '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'",
  '&apos;': "'", '&hellip;': '…', '&mdash;': '—', '&ndash;': '–', '&ldquo;': '“', '&rdquo;': '”',
  '&lsquo;': '‘', '&rsquo;': '’',
};

/**
 * 把 Confluence storage format（XHTML）转成保留段落结构的纯文本。
 */
export function htmlToText(html: string): string {
  return (html || '')
    // 代码块宏的 CDATA 内容保留
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    // 块级元素前后换行，保持段落边界
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|h[1-6]|li|tr|table|ul|ol|pre|blockquote|ac:structured-macro|ac:rich-text-body)[^>]*>/gi, '\n')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&[a-z]+;|&#\d+;/gi, (e) => {
      if (ENTITIES[e]) return ENTITIES[e];
      const m = e.match(/^&#(\d+);$/);
      return m ? String.fromCodePoint(Number(m[1])) : ' ';
    })
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 按段落切块，相邻短段落合并，超长段落硬切。
 */
export function chunkText(text: string, target = 600, max = 900): string[] {
  const paras = text.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let buf = '';
  const flush = () => {
    if (buf) chunks.push(buf);
    buf = '';
  };
  for (const p of paras) {
    if (p.length > max) {
      flush();
      for (let i = 0; i < p.length; i += target) chunks.push(p.slice(i, i + target));
      continue;
    }
    if (buf && buf.length + p.length + 1 > target) flush();
    buf = buf ? `${buf}\n${p}` : p;
  }
  flush();
  return chunks;
}

/**
 * Okapi BM25：对一组文档（已分词）按查询词打分。
 * queryWeights 为「查询词 → 权重」，用于让核心关键词比扩展词更重要。
 */
export function bm25Scores(
  queryWeights: Map<string, number>,
  docs: string[][],
  k1 = 1.2,
  b = 0.75,
): number[] {
  const N = docs.length;
  if (N === 0) return [];
  const qTerms = [...queryWeights.keys()];
  const avgLen = docs.reduce((s, d) => s + d.length, 0) / N || 1;

  const tfs = docs.map((d) => {
    const tf = new Map<string, number>();
    for (const t of d) tf.set(t, (tf.get(t) || 0) + 1);
    return tf;
  });

  // 前缀匹配只对拉丁词生效，先按文档挑出候选 token，避免每个查询词全量扫一遍
  // （Jira 里常写成 _iperf、__log 这种带下划线的形式，所以允许下划线）
  const latin = docs.map((d) => d.filter((t) => /^_*[a-z0-9]{4,}_*$/.test(t)));

  /** 词频：精确命中算全量，前缀命中按 0.7 折算 */
  const termFreq = (i: number, term: string): number => {
    const exact = tfs[i].get(term);
    if (exact) return exact;
    for (const tok of latin[i]) if (prefixMatch(term, tok)) return 0.7;
    return 0;
  };

  const df = new Map<string, number>();
  for (const t of qTerms) {
    let n = 0;
    for (let i = 0; i < N; i++) if (termFreq(i, t) > 0) n++;
    df.set(t, n);
  }

  return docs.map((d, i) => {
    let score = 0;
    for (const t of qTerms) {
      const f = termFreq(i, t);
      if (!f) continue;
      const n = df.get(t) || 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += (queryWeights.get(t) || 0) * idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avgLen)));
    }
    return score;
  });
}

/**
 * 把检索词变成可安全放进 CQL / JQL 字符串字面量的内容。
 * text ~ 底层是 Lucene 查询，: ( ) [ ] 等是语法字符，转义规则在不同版本间不一致，
 * 对关键词检索而言它们也不携带信息，直接替换成空格最稳妥。
 */
export function sanitizeTerm(term: string): string {
  return (term || '')
    // 控制字符：Jira 会直接拒绝含控制字符的查询
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\"'+!(){}[\]^~*?:/&|<>=]/g, ' ')
    // 只保留词中间的连字符（如 SDK-220），开头的 - 在 Lucene 中表示 NOT
    .replace(/(^|\s)-+/g, '$1')
    // 单独的布尔运算符会被当成语法或停用词，导致 0 结果
    .replace(/(^|\s)(and|or|not)(?=\s|$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 带超时的 fetch，避免某个慢接口拖垮整个请求。
 */
export function fetchWithTimeout(url: string, init: RequestInit = {}, ms = 8000): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
}
