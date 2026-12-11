import { bm25Scores, chunkText, tokenize } from './text';
import type { RankedDocument, SearchPlan, SearchResult } from './types';

// 放进 LLM 上下文的正文总字符预算（中文约 1 字 ≈ 1 token）
const CONTEXT_CHAR_BUDGET = 12000;
// 单篇文档最多取几个段落，避免一篇长文档挤占全部预算
const MAX_PASSAGES_PER_DOC = 3;
// 最终最多引用几篇文档
const MAX_DOCS = 8;
// 词法相关性与召回名次先验的融合权重
const LEXICAL_WEIGHT = 0.75;
// 用户点名来源的加成：足以让该来源占据多数名额，但不至于让另一个来源彻底消失
const SOURCE_BOOST = 0.3;
// RRF 常数
const RRF_K = 60;

/**
 * 构造带权重的查询词：核心关键词 > 完整问题 > 扩展词。
 */
export function buildQueryWeights(plan: SearchPlan): Map<string, number> {
  const weights = new Map<string, number>();
  const add = (text: string, w: number) => {
    for (const t of tokenize(text)) weights.set(t, Math.max(weights.get(t) || 0, w));
  };
  add(plan.standaloneQuery, 1);
  for (const e of plan.expansions) add(e, 0.6);
  for (const k of plan.keywords) add(k, 2);
  for (const k of plan.issueKeys) add(k, 2);
  return weights;
}

/**
 * 关键词整体出现（如 "CV184X"、"编译环境"）时给额外加分，
 * 弥补分词切法不一致导致的漏匹配。
 */
function phraseBonus(text: string, plan: SearchPlan): number {
  const lower = text.toLowerCase();
  let bonus = 0;
  for (const k of [...plan.keywords, ...plan.issueKeys]) {
    if (k.length >= 2 && lower.includes(k.toLowerCase())) bonus += 1;
  }
  return bonus;
}

function normalize(xs: number[]): number[] {
  const max = Math.max(0, ...xs);
  return max > 0 ? xs.map((x) => x / max) : xs.map(() => 0);
}

/**
 * 对整篇候选（标题 + 正文/摘要）做粗排，用于决定抓取哪些页面的正文。
 */
export function scoreDocuments(plan: SearchPlan, docs: SearchResult[]): number[] {
  const weights = buildQueryWeights(plan);
  const texts = docs.map((d) => `${d.title}\n${d.title}\n${d.content}`);
  const lexical = normalize(
    bm25Scores(weights, texts.map(tokenize)).map((s, i) => s + phraseBonus(texts[i], plan)),
  );
  const prior = normalize(docs.map((d) => 1 / (RRF_K + d.recallRank)));
  return docs.map((_, i) => LEXICAL_WEIGHT * lexical[i] + (1 - LEXICAL_WEIGHT) * prior[i]);
}

interface Passage {
  docIndex: number;
  order: number;
  text: string;
  lexical: number;
  score: number;
}

/**
 * 段落级重排：把所有候选切成段落，统一用 BM25 + 召回名次先验打分，
 * 在字符预算内挑出最相关的段落，按文档聚合返回。
 */
export function rerank(plan: SearchPlan, docs: SearchResult[]): RankedDocument[] {
  if (docs.length === 0) return [];
  const weights = buildQueryWeights(plan);

  const passages: Passage[] = [];
  docs.forEach((doc, docIndex) => {
    const chunks = chunkText(doc.content);
    (chunks.length > 0 ? chunks : [doc.title]).forEach((text, order) => {
      passages.push({ docIndex, order, text, lexical: 0, score: 0 });
    });
  });

  // 标题和元信息拼进每个段落参与打分：标题/指派人对上了说明整篇都相关。
  // 元信息必须算进来——「搜某人未解决的单」时关键词只出现在 assignee 字段里，
  // 正文里根本没有，不参与打分这些单会被当成零相关直接丢掉。
  const scoringTexts = passages.map(
    (p) => `${docs[p.docIndex].title}\n${docs[p.docIndex].meta || ''}\n${p.text}`,
  );
  const raw = bm25Scores(weights, scoringTexts.map(tokenize)).map(
    (s, i) => s + phraseBonus(scoringTexts[i], plan),
  );
  const lexical = normalize(raw);
  const prior = normalize(passages.map((p) => 1 / (RRF_K + docs[p.docIndex].recallRank)));
  // 用户直接点名的 issue、结构化过滤（指派人/状态）命中的单必须进入上下文，
  // 它们的内容里往往不含检索词，纯词法打分会被无关却"字面命中"的文档挤掉
  const pinned = new Set(plan.issueKeys.map((k) => k.toUpperCase()));
  passages.forEach((p, i) => {
    const doc = docs[p.docIndex];
    p.lexical = raw[i];
    p.score = LEXICAL_WEIGHT * lexical[i] + (1 - LEXICAL_WEIGHT) * prior[i];
    if (plan.prefer && doc.source === plan.prefer) p.score += SOURCE_BOOST;
    const pin = doc.source === 'jira' && pinned.has(doc.id.toUpperCase()) ? 1 : doc.pin || 0;
    if (pin > 0) {
      p.score += pin;
      p.lexical = Math.max(p.lexical, 1);
    }
  });

  passages.sort((a, b) => b.score - a.score);

  const picked = new Map<number, Passage[]>();
  let used = 0;
  for (const p of passages) {
    // 与查询毫无词法重叠的段落只允许作为文档开头（概述）入选
    if (p.lexical === 0 && p.order !== 0) continue;
    const list = picked.get(p.docIndex);
    if (!list && picked.size >= MAX_DOCS) continue;
    if (list && list.length >= MAX_PASSAGES_PER_DOC) continue;
    if (used + p.text.length > CONTEXT_CHAR_BUDGET) continue;
    used += p.text.length;
    if (list) list.push(p);
    else picked.set(p.docIndex, [p]);
  }

  // 文档按其最佳段落得分排序；同一文档内段落恢复原文顺序，保证可读性
  return [...picked.entries()]
    .map(([docIndex, ps]) => ({
      doc: docs[docIndex],
      score: Math.max(...ps.map((p) => p.score)),
      passages: ps.sort((a, b) => a.order - b.order).map((p) => p.text),
    }))
    .sort((a, b) => b.score - a.score);
}
