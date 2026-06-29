'use client';

/**
 * ChatShell — owns the conversation state and drives the streaming fetch
 * against `/api/chat/stream`.
 *
 * SSE transport decision: the web platform's `EventSource` only supports
 * `GET` requests, and we POST the user message for two reasons:
 *   1. Messages can be up to 16 KB — too large for URL params.
 *   2. Writing to a user session via GET is a CSRF magnet.
 *
 * So we use `fetch()` + `ReadableStream` parsing on the client, which is
 * both the Entenna pattern (Design §8 reference) and the pattern MDN
 * recommends for POST-initiated streams. Reconnection logic is minimal in
 * v1 — on stream failure we surface an error bubble and let the user retry.
 * A `reconnect` feature flag was considered in Requirements 3.5 but isn't
 * shipped as a separate client in v1.
 */

import { useCallback, useRef, useState } from 'react';

import { parseSseStream } from '@/lib/sseParser';
import type { SseEvent } from '@shared/sse';

import { ChatShellHeader } from './ChatShellHeader';
import { Composer } from './Composer';
import { MessageList } from './MessageList';
import type { UiMessage } from './types';

const SESSION_STORAGE_KEY = 'agentic-streaming-pattern:session-id';

function uuidV4(): string {
  return crypto.randomUUID();
}

function getOrMintSessionId(): string {
  if (typeof window === 'undefined') return uuidV4();
  const existing = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
  if (existing !== null && existing.length > 0) return existing;
  const fresh = uuidV4();
  window.sessionStorage.setItem(SESSION_STORAGE_KEY, fresh);
  return fresh;
}

export function ChatShell() {
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [sending, setSending] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const updateAssistant = useCallback((id: string, fn: (prev: UiMessage) => UiMessage) => {
    setMessages((prev) => prev.map((m) => (m.id === id ? fn(m) : m)));
  }, []);

  const send = useCallback(
    async (text: string): Promise<void> => {
      if (sending) return;
      setSending(true);

      const sessionId = getOrMintSessionId();
      const userId = uuidV4();
      const assistantId = uuidV4();

      setMessages((prev) => [
        ...prev,
        { role: 'user', id: userId, content: text },
        {
          role: 'assistant',
          id: assistantId,
          content: '',
          toolCalls: [],
          streaming: true,
        },
      ]);

      const abort = new AbortController();
      abortRef.current = abort;

      try {
        const res = await fetch('/api/chat/stream', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-session-id': sessionId,
            accept: 'text/event-stream',
          },
          body: JSON.stringify({ message: text }),
          signal: abort.signal,
        });
        if (res.body === null) throw new Error('no_response_body');

        const stream = bodyToAsyncIterable(res.body);
        for await (const ev of parseSseStream(stream)) {
          applyEvent(ev, assistantId, updateAssistant);
          if (ev.event === 'done' || ev.event === 'error') {
            // The producer always sends a `done` after an `error`, so we
            // don't break here on `error` — we let the stream flush.
          }
        }
      } catch (err) {
        const message =
          err instanceof DOMException && err.name === 'AbortError' ? 'cancelled' : 'stream_failed';
        updateAssistant(assistantId, (prev) =>
          prev.role === 'assistant' ? { ...prev, streaming: false, errorMessage: message } : prev,
        );
      } finally {
        updateAssistant(assistantId, (prev) =>
          prev.role === 'assistant' ? { ...prev, streaming: false } : prev,
        );
        setSending(false);
        abortRef.current = null;
      }
    },
    [sending, updateAssistant],
  );

  return (
    <div className="flex flex-col h-screen bg-white">
      <ChatShellHeader />
      <MessageList messages={messages} />
      <Composer onSend={send} disabled={sending} />
    </div>
  );
}

function applyEvent(
  ev: SseEvent,
  assistantId: string,
  updateAssistant: (id: string, fn: (prev: UiMessage) => UiMessage) => void,
): void {
  switch (ev.event) {
    case 'delta':
      updateAssistant(assistantId, (prev) =>
        prev.role === 'assistant' ? { ...prev, content: prev.content + ev.data.text } : prev,
      );
      return;
    case 'tool_call':
      updateAssistant(assistantId, (prev) =>
        prev.role === 'assistant'
          ? { ...prev, toolCalls: [...prev.toolCalls, { name: ev.data.name }] }
          : prev,
      );
      return;
    case 'tool_result':
      updateAssistant(assistantId, (prev) => {
        if (prev.role !== 'assistant') return prev;
        const nextCalls = [...prev.toolCalls];
        for (let i = nextCalls.length - 1; i >= 0; i--) {
          if (nextCalls[i]!.name === ev.data.name && nextCalls[i]!.summary === undefined) {
            nextCalls[i] = { ...nextCalls[i]!, summary: ev.data.result_summary };
            break;
          }
        }
        return { ...prev, toolCalls: nextCalls };
      });
      return;
    case 'error':
      updateAssistant(assistantId, (prev) =>
        prev.role === 'assistant' ? { ...prev, errorMessage: `Error: ${ev.data.code}` } : prev,
      );
      return;
    case 'done':
      updateAssistant(assistantId, (prev) =>
        prev.role === 'assistant' ? { ...prev, streaming: false } : prev,
      );
      return;
  }
}

function bodyToAsyncIterable(stream: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]() {
      const reader = stream.getReader();
      return {
        async next() {
          const { value, done } = await reader.read();
          if (done) return { value: undefined as unknown as Uint8Array, done: true };
          return { value, done: false };
        },
        async return() {
          try {
            await reader.cancel();
          } catch {
            /* ignored */
          }
          return { value: undefined as unknown as Uint8Array, done: true };
        },
      };
    },
  };
}
