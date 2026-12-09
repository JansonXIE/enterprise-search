import { createOpenAI } from '@ai-sdk/openai';

// 使用兼容 OpenAI 接口的大模型服务（DeepSeek / OpenAI / 其他兼容服务）
const provider = createOpenAI({
  apiKey: process.env.API_KEY,
  baseURL: process.env.BASE_URL,
});

// .chat() 强制走 Chat Completions API，而非 OpenAI Responses API
export const chatModel = provider.chat(process.env.MODEL || 'deepseek-chat');
