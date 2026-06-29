import { MarkdownRenderer } from './MarkdownRenderer';
import { ToolCallChip } from './ToolCallChip';
import type { UiMessage } from './types';

export function MessageBubble({ message }: { message: UiMessage }) {
  if (message.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[70%] px-4 py-3 rounded-2xl rounded-br-md bg-blue-600 text-white shadow-sm" aria-label="User message">
          <p className="whitespace-pre-wrap text-sm">{message.content}</p>
        </div>
      </div>
    );
  }
  return (
    <div className="flex justify-start">
      <div className="max-w-[80%] px-4 py-3 rounded-2xl rounded-bl-md bg-gray-100 text-gray-900 shadow-sm" aria-label="Assistant message">
        <div className="text-sm leading-relaxed">
          <MarkdownRenderer content={message.content} />
          {message.streaming && <span className="streaming-cursor" aria-hidden="true" data-testid="streaming-cursor" />}
        </div>
        {message.toolCalls.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-2 pt-2 border-t border-gray-200">
            {message.toolCalls.map((tc, i) => (
              <ToolCallChip key={`${tc.name}-${i}`} tool={tc} />
            ))}
          </div>
        )}
        {message.errorMessage !== undefined && (
          <div className="mt-2 px-3 py-2 rounded-lg bg-red-50 text-red-700 text-xs" role="alert">
            {message.errorMessage}
          </div>
        )}
      </div>
    </div>
  );
}
