'use client';

import React, { type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

interface MarkdownRendererProps {
  content: string;
  className?: string;
}

export function MarkdownRenderer({ content, className = '' }: MarkdownRendererProps) {
  return (
    <div className={`markdown-content ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: ({ children }: { children?: ReactNode }) => (
            <h1 className="text-xl font-bold mb-3 text-gray-900">{children}</h1>
          ),
          h2: ({ children }: { children?: ReactNode }) => (
            <h2 className="text-lg font-bold mb-2 text-gray-900">{children}</h2>
          ),
          h3: ({ children }: { children?: ReactNode }) => (
            <h3 className="text-base font-semibold mb-2 text-gray-900">{children}</h3>
          ),
          h4: ({ children }: { children?: ReactNode }) => (
            <h4 className="text-sm font-semibold mb-1 text-gray-900">{children}</h4>
          ),
          p: ({ children }: { children?: ReactNode }) => (
            <p className="mb-2 leading-relaxed text-gray-800">{children}</p>
          ),
          ul: ({ children }: { children?: ReactNode }) => (
            <ul className="list-disc list-inside mb-2 space-y-1 text-gray-800">{children}</ul>
          ),
          ol: ({ children }: { children?: ReactNode }) => (
            <ol className="list-decimal list-inside mb-2 space-y-1 text-gray-800">{children}</ol>
          ),
          li: ({ children }: { children?: ReactNode }) => (
            <li className="text-gray-800">{children}</li>
          ),
          table: ({ children }: { children?: ReactNode }) => (
            <div className="overflow-x-auto mb-3">
              <table className="min-w-full border border-gray-300 rounded-lg">{children}</table>
            </div>
          ),
          thead: ({ children }: { children?: ReactNode }) => (
            <thead className="bg-gray-50">{children}</thead>
          ),
          tbody: ({ children }: { children?: ReactNode }) => (
            <tbody className="divide-y divide-gray-200">{children}</tbody>
          ),
          tr: ({ children }: { children?: ReactNode }) => (
            <tr className="hover:bg-gray-50">{children}</tr>
          ),
          th: ({ children }: { children?: ReactNode }) => (
            <th className="px-3 py-2 text-left text-xs font-medium text-gray-700 uppercase tracking-wider border-b border-gray-300">
              {children}
            </th>
          ),
          td: ({ children }: { children?: ReactNode }) => (
            <td className="px-3 py-2 text-sm text-gray-800 border-b border-gray-200">
              {children}
            </td>
          ),
          code: ({ children, className: codeClassName }: { children?: ReactNode; className?: string }) => {
            const isInline = !codeClassName;
            if (isInline) {
              return (
                <code className="bg-gray-200 text-gray-800 px-1 py-0.5 rounded text-sm font-mono">
                  {children}
                </code>
              );
            }
            return (
              <pre className="bg-gray-800 text-gray-100 p-3 rounded-lg overflow-x-auto mb-2">
                <code className="text-sm font-mono">{children}</code>
              </pre>
            );
          },
          blockquote: ({ children }: { children?: ReactNode }) => (
            <blockquote className="border-l-4 border-blue-400 pl-4 py-2 mb-2 bg-blue-50 text-gray-800 italic">
              {children}
            </blockquote>
          ),
          strong: ({ children }: { children?: ReactNode }) => (
            <strong className="font-semibold text-gray-900">{children}</strong>
          ),
          em: ({ children }: { children?: ReactNode }) => (
            <em className="italic text-gray-800">{children}</em>
          ),
          hr: () => (
            <hr className="my-4 border-gray-300" />
          ),
          a: ({ children, href }: { children?: ReactNode; href?: string }) => (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-600 hover:text-blue-800 underline"
            >
              {children}
            </a>
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
