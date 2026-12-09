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

  const df = new Map<string, number>();
  const tfs = docs.map((d) => {
    const tf = new Map<string, number>();
    for (const t of d) tf.set(t, (tf.get(t) || 0) + 1);
    for (const t of qTerms) if (tf.has(t)) df.set(t, (df.get(t) || 0) + 1);
    return tf;
  });

  return docs.map((d, i) => {
    let score = 0;
    for (const t of qTerms) {
      const f = tfs[i].get(t);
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
