import { streamText } from 'ai';
import { chatModel } from '@/services/llm';
import { rewriteQuery, type ChatTurn } from '@/services/query';
import { formatContext, retrieve } from '@/services/search';

// Adjust this depending on your hosting provider
export const maxDuration = 60;

// 从 UIMessage 中提取纯文本内容
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractText(message: any): string {
  if (typeof message?.content === 'string') return message.content;
  if (message?.parts) {
    return message.parts
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((p: any) => p.type === 'text')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((p: any) => p.text)
      .join('');
  }
  return String(message?.content || '');
}

// 将 UIMessage[] 转换为 streamText 可用的 ModelMessage[]
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toModelMessages(uiMessages: any[]): ChatTurn[] {
  return uiMessages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => ({ role: m.role, content: extractText(m) }))
    .filter((m) => m.content.trim().length > 0);
}

export async function POST(req: Request) {
  try {
    const { messages } = await req.json();
    const modelMessages = toModelMessages(messages || []);
    if (modelMessages.length === 0) {
      return new Response(JSON.stringify({ error: 'Empty message' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
    console.log('[API] Received query:', modelMessages[modelMessages.length - 1].content);

    // 1. 结合对话历史，把问题改写成检索计划（补全指代、分词、同义扩展）
    const plan = await rewriteQuery(modelMessages);

    // 2. 并行召回 Confluence + Jira，段落级重排后截取到上下文预算内
    const docs = plan.needSearch ? await retrieve(plan) : [];

    const contextSection = plan.needSearch
      ? `Context:\n${formatContext(docs)}`
      : 'No retrieval was performed for this turn because the user is not asking for new information (e.g. greeting, or asking about the previous answer). Rely on the conversation history.';

    const systemPrompt = `You are a helpful, intelligent enterprise knowledge assistant.
Your primary task is to answer the user's question based strictly on the provided context retrieved from the internal Confluence (wiki) system and the internal Jira issue tracker.

${contextSection}

Guidelines:
1. If the answer is not contained in the Context, directly state that you cannot find the information in the internal wiki or Jira.
2. Structure your answer using markdown for readability.
3. Distinguish source types: Confluence documents are documentation pages; Jira documents are issues (bugs, requirements, support tickets) and may describe a problem rather than a final answer. When a Jira issue only reports a problem, say so and mention its status.
4. Documents are ordered by relevance, and each contains only the most relevant excerpts rather than the full text. Do not assume information is absent from a page just because it is not in the excerpt.
5. VERY IMPORTANT: You MUST cite your sources. When you use information from a Document, append a citation like [Document X] inline. At the very end of your response, list the references with their URLs formatted as markdown links.
6. When comparing items or presenting structured data, use a GitHub-flavored markdown table. Every table MUST have a header row, a delimiter row of dashes, and aligned columns. Never use tabs, spaces, or plain text columns to align data. Example:

| 指标 | 产品 A | 产品 B |
| --- | --- | --- |
| 主频 | 850 MHz | 1650 MHz |

7. Do not wrap tables, headings, or bold text inside code fences.`;

    // 3. Stream the response from the LLM
    const result = streamText({
      model: chatModel,
      system: systemPrompt,
      messages: modelMessages,
    });

    return result.toUIMessageStreamResponse();
  } catch (error) {
    console.error('Error in chat route:', error);
    return new Response(JSON.stringify({ error: 'Failed to process request' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }
}
