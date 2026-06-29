'use client';
import { useCallback, useState } from 'react';

type ComposerProps = { onSend: (text: string) => void; disabled: boolean };

export function Composer({ onSend, disabled }: ComposerProps) {
  const [text, setText] = useState('');

  const trySend = useCallback(() => {
    const trimmed = text.trim();
    if (trimmed.length === 0 || disabled) return;
    onSend(trimmed);
    setText('');
  }, [text, disabled, onSend]);

  return (
    <div className="border-t border-gray-200 bg-white px-6 py-4">
      <form onSubmit={(e) => { e.preventDefault(); trySend(); }} className="flex items-end gap-3">
        <label htmlFor="composer-input" className="sr-only">Message</label>
        <textarea
          id="composer-input"
          className="flex-1 resize-none rounded-xl border border-gray-300 px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent placeholder-gray-400 disabled:bg-gray-50"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Type a message..."
          disabled={disabled}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); trySend(); }
          }}
          rows={2}
        />
        <button
          type="submit"
          disabled={disabled || text.trim().length === 0}
          className="flex items-center justify-center w-10 h-10 rounded-full bg-blue-600 text-white hover:bg-blue-700 disabled:bg-gray-300 disabled:cursor-not-allowed transition-colors shadow-sm"
        >
          <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 19V5m0 0l-7 7m7-7l7 7" />
          </svg>
        </button>
      </form>
      <p className="text-xs text-gray-400 mt-1.5 ml-1">Enter to send · Shift+Enter for newline</p>
    </div>
  );
}
