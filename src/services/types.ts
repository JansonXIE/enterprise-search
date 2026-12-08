export interface SearchResult {
  id: string;
  title: string;
  url: string;
  content: string;
  source: "confluence" | "jira";
}
