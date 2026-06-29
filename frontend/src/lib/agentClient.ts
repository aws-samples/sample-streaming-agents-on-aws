/**
 * Agent-service client used by the BFF.
 *
 * Design refs: §3.2 (interface), §7.1 (auth), §8.1 (SSE framing).
 *
 * The client is server-only — it must never ship to the browser because it
 * reads the process-level HMAC and session secrets. The SSE path the browser
 * talks to is `/api/chat/stream` in this Next.js app, which proxies here.
 */

import type { SseEvent, StreamRequest, Principal } from '@shared/sse';

import { getConfig } from './config';
import { buildServiceToken } from './hmac';
import { signPrincipal } from './sessionCookie';
import { parseSseStream } from './sseParser';

export type StreamChatParams = {
  sessionId: string;
  userMessage: string;
  principal: Principal;
  /** Optional correlation id; if omitted, one is minted. */
  requestId?: string;
  /** Forwarded abort signal — cancels the upstream fetch on client disconnect. */
  signal?: AbortSignal;
};

/**
 * POST to the agent service and yield parsed SSE events. The underlying
 * fetch is aborted if the caller's `AbortSignal` fires — this is how the
 * BFF propagates client disconnects upstream (Requirements 3.5, Design
 * §11 "SSE client disconnects").
 */
export async function* streamChat(params: StreamChatParams): AsyncIterable<SseEvent> {
  const cfg = getConfig();
  const body: StreamRequest = { message: params.userMessage };
  const bodyBytes = new TextEncoder().encode(JSON.stringify(body));

  const [serviceToken, principalJws] = await Promise.all([
    buildServiceToken(bodyBytes, cfg.serviceTokenSecret),
    signPrincipal(
      { sub: params.principal.sub, email: params.principal.email, roles: params.principal.roles },
      cfg.sessionSecret,
      { issuedAt: params.principal.iat, expiresAt: params.principal.exp },
    ),
  ]);

  const url = `${cfg.agentInternalUrl}/invoke-streaming/${params.sessionId}`;
  const requestId = params.requestId ?? crypto.randomUUID();

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'x-service-token': serviceToken,
      'x-principal': principalJws,
      'x-request-id': requestId,
    },
    body: bodyBytes,
    signal: params.signal,
    // Next.js fetch caching on server routes would be catastrophic for SSE.
    cache: 'no-store',
  });

  if (!res.ok || res.body === null) {
    // Surface a single error event so the UI renders something actionable.
    yield {
      event: 'error',
      data: { code: 'internal', message: `agent_http_${res.status}` },
    };
    yield { event: 'done', data: { message_id: requestId, tokens_in: 0, tokens_out: 0 } };
    return;
  }

  const chunks = readableStreamToAsyncIterable(res.body);
  yield* parseSseStream(chunks);
}

function readableStreamToAsyncIterable(
  stream: ReadableStream<Uint8Array>,
): AsyncIterable<Uint8Array> {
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

/** SSE frame serializer used by the BFF proxy when forwarding to the browser. */
export function formatSseFrame(ev: SseEvent): string {
  return `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`;
}
