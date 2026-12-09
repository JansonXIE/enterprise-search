export type Source = 'confluence' | 'jira';

/**
 * 查询改写的结果：检索层只依赖它，不再直接使用用户原话。
 */
export interface SearchPlan {
  /** 是否需要检索（寒暄、对上文的总结/翻译等不需要） */
  needSearch: boolean;
  /** 补全指代后、可独立理解的问题 */
  standaloneQuery: string;
  /** 核心检索词（已分好词，去掉虚词），按重要性排序 */
  keywords: string[];
  /** 同义词 / 中英文对照 / 缩写展开，只用于扩大召回 */
  expansions: string[];
  /** 问题中出现的 Jira issue key */
  issueKeys: string[];
}

/**
 * 召回阶段的候选文档。
 */
export interface SearchResult {
  id: string;
  title: string;
  url: string;
  source: Source;
  /** 用于重排和喂给 LLM 的正文（Confluence 为页面正文或摘要，Jira 为描述 + 评论） */
  content: string;
  /** 始终随文档一起展示的元信息（如 Jira 的状态、优先级） */
  meta?: string;
  /** 在本来源召回结果中的名次（0 起），用作重排时的先验 */
  recallRank: number;
}

/**
 * 重排后选中、最终放进上下文的文档（只含得分最高的若干段落）。
 */
export interface RankedDocument {
  doc: SearchResult;
  passages: string[];
  score: number;
}
