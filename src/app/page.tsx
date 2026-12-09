// @ts-nocheck
"use client";

import { useChat } from '@ai-sdk/react';
import { Search, ArrowRight, Loader2, Database } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import { useEffect, useRef, useState } from 'react';

// 将 [Document X] 和 [Document X, Y, Z] 引用转换为上标，并简化为 [X] / [X, Y, Z]
function formatDocRefs(text: string): string {
  return text
    .replace(/\[Document\s+([\d,\s]+)\]/g, (_match, nums) => `<sup class="doc-ref">[${nums.replace(/\s+/g, ' ').trim()}]</sup>`)
    .replace(/\[Document\s+(\d+)\]/g, (_match, num) => `<sup class="doc-ref">[${num}]</sup>`);
}

// 用制表符对齐的伪表格（模型有时不用 | 语法）转成 GFM 表格
function tabsToGfmTables(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let i = 0;
  let inFence = false;

  const toRow = (line: string) =>
    `| ${line.split('\t').map((c) => c.trim().replace(/\|/g, '\\|')).join(' | ')} |`;

  while (i < lines.length) {
    const line = lines[i];

    // 代码块内的制表符属于原始内容，不转换
    if (line.trim().startsWith('```')) {
      inFence = !inFence;
      out.push(line);
      i++;
      continue;
    }
    if (inFence) {
      out.push(line);
      i++;
      continue;
    }

    if (line.split('\t').length >= 2) {
      const block: string[] = [];
      while (i < lines.length && !lines[i].trim().startsWith('```') && lines[i].split('\t').length >= 2) {
        block.push(lines[i]);
        i++;
      }
      if (block.length >= 2) {
        const width = Math.max(...block.map((l) => l.split('\t').length));
        const sep = `| ${Array(width).fill('---').join(' | ')} |`;
        out.push(toRow(block[0]), sep, ...block.slice(1).map(toRow), '');
        continue;
      }
      // 单行不成表，原样保留
      out.push(block[0]);
      continue;
    }

    out.push(line);
    i++;
  }
  return out.join('\n');
}

// 补上缺失的分隔行，否则 GFM 不会把它渲染成表格
function repairPipeTables(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  const isRow = (s: string) => s.length > 2 && s.startsWith('|') && s.endsWith('|');
  const isDelimiter = (s: string) => /^\|[\s:|-]+\|$/.test(s) && s.includes('-');
  let inTable = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    out.push(lines[i]);

    if (!isRow(trimmed)) {
      inTable = false;
      continue;
    }
    // 只在表头行之后补一次分隔行，且仅当下一行也是数据行
    if (!inTable) {
      inTable = true;
      const next = (lines[i + 1] ?? '').trim();
      if (isRow(next) && !isDelimiter(next)) {
        const width = trimmed.split('|').length - 2;
        out.push(`| ${Array(width).fill('---').join(' | ')} |`);
      }
    }
  }
  return out.join('\n');
}

function normalizeMarkdown(text: string): string {
  return formatDocRefs(repairPipeTables(tabsToGfmTables(text)));
}

export default function Home() {
  const { messages, sendMessage, status } = useChat();
  const [input, setInput] = useState('');
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const isLoading = status === 'submitted' || status === 'streaming';

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }

  useEffect(() => {
    scrollToBottom();
  }, [messages]);

  const hasMessages = messages.length > 0;

  const handleSubmit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!input.trim() || isLoading) return;
    sendMessage({ text: input });
    setInput('');
  };

  return (
    <main className="flex min-h-screen flex-col font-sans">
      <header className="flex items-center justify-between p-4 border-b border-gray-200 dark:border-gray-800 bg-white/50 dark:bg-black/50 backdrop-blur-md sticky top-0 z-10 transition-colors">
        <div className="flex items-center gap-2">
          <Database className="w-5 h-5 text-blue-600 dark:text-blue-400" />
          <span className="font-semibold tracking-tight text-lg">Enterprise Search</span>
        </div>
      </header>

      <div className={`flex flex-col items-center justify-center p-4 transition-all duration-700 w-full flex-1 ${hasMessages ? 'justify-start pt-8 pb-32' : ''}`}>
        
        {!hasMessages && (
          <div className="w-full max-w-2xl text-center space-y-6 fade-in flex flex-col items-center justify-center mt-[-10vh]">
            <h1 className="text-4xl md:text-5xl font-bold tracking-tight text-transparent bg-clip-text bg-gradient-to-br from-gray-900 to-gray-500 dark:from-gray-100 dark:to-gray-500 pb-2">
              你想了解什么？
            </h1>
            <p className="text-lg text-gray-500 dark:text-gray-400 max-w-xl mx-auto">
              使用自然语言搜索内部 Confluence 文档、Jira 问题以及公司知识库。
            </p>
          </div>
        )}

        {hasMessages && (
          <div className="w-full max-w-3xl space-y-8 animate-in slide-in-from-bottom-4 duration-500">
            {messages.map((m) => (
              <div key={m.id} className="flex flex-col">
                {m.role === 'user' ? (
                  <h2 className="text-2xl font-semibold mb-2 text-black dark:text-white">
                    {typeof m.content === 'string' ? m.content : m.parts?.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('')}
                  </h2>
                ) : (
                  <div className="markdown-content text-gray-800 dark:text-gray-200">
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      rehypePlugins={[rehypeRaw]}
                      components={{
                        table: ({ node, ...props }) => (
                          <div className="table-wrapper">
                            <table {...props} />
                          </div>
                        ),
                      }}
                    >
                      {normalizeMarkdown(typeof m.content === 'string' ? m.content : m.parts?.filter((p: any) => p.type === 'text').map((p: any) => p.text).join(''))}
                    </ReactMarkdown>
                  </div>
                )}
              </div>
            ))}
            
            {isLoading && (
               <div className="flex items-center gap-3 text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/20 p-4 rounded-lg border border-blue-100 dark:border-blue-900/50">
                 <Loader2 className="w-5 h-5 animate-spin" />
                 <span className="font-medium">Searching Confluence &amp; Jira, summarizing results...</span>
               </div>
            )}
            <div ref={messagesEndRef} />
          </div>
        )}

        <div className={`w-full max-w-3xl px-4 transition-all duration-500 z-20 ${hasMessages ? 'fixed bottom-8' : 'mt-8'}`}>
          <form onSubmit={handleSubmit} className="relative flex items-center shadow-xl dark:shadow-2xl dark:shadow-black/50 overflow-hidden bg-white dark:bg-[#1C1C1C] rounded-2xl border border-gray-200 dark:border-gray-700 focus-within:ring-2 focus-within:ring-blue-500/50 focus-within:border-blue-500 transition-all">
            <Search className="absolute left-6 text-gray-400 w-5 h-5 pointer-events-none" />
            <input
              type="text"
              className="w-full py-5 pl-14 pr-16 bg-transparent outline-none text-lg text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500"
              placeholder="Ask anything..."
              value={input}
              onChange={(e) => setInput(e.target.value)}
            />
            <button
              type="submit"
              disabled={!input?.trim() || isLoading}
              className="absolute right-3 p-3 bg-blue-600 hover:bg-blue-700 disabled:bg-gray-200 dark:disabled:bg-gray-800 dark:disabled:text-gray-600 disabled:cursor-not-allowed text-white rounded-xl transition-colors flex items-center justify-center transform active:scale-95"
            >
              <ArrowRight className="w-5 h-5" />
            </button>
          </form>

        </div>

      </div>
    </main>
  );
}
