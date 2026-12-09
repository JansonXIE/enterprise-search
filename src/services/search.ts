import { searchConfluence } from './confluence';
import { searchJira } from './jira';
import { rerank } from './rerank';
import type { RankedDocument, SearchPlan } from './types';

/**
 * 检索主流程：两个来源并行召回 → 统一段落级重排。
 */
export async function retrieve(plan: SearchPlan): Promise<RankedDocument[]> {
  const started = Date.now();
  const [confluence, jira] = await Promise.all([searchConfluence(plan), searchJira(plan)]);
  // 来源之间的 recallRank 是独立的，两边的第 1 名先验相同，由正文相关性决定最终顺序
  const ranked = rerank(plan, [...confluence, ...jira]);
  console.log(
    `[Search] ${confluence.length} confluence + ${jira.length} jira candidates → ${ranked.length} docs in ${Date.now() - started}ms`,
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
