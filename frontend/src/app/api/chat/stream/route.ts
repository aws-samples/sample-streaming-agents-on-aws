/**
 * POST /api/chat/stream
 *
 * The BFF's one streaming entry point. The browser POSTs a JSON body
 * `{ message: string }` along with an `X-Session-Id` header. We:
 *
 *   1. Verify the session cookie and extract the principal.
 *   2. Mint a session id if none supplied.
 *   3. Open a POST to the agent service via `streamChat` (with HMAC + JWS).
 *   4. Pipe SSE events through to the browser as `text/event-stream`.
 *   5. Abort the upstream fetch if the client disconnects.
 *
 * Design refs:  §3.2, §3.5, §8.1, §11.
 * Requirements: 3.1, 3.2, 3.5, 5.2, 5.3.
 */

import { NextRequest } from 'next/server';

import { formatSseFrame, streamChat } from '@/lib/agentClient';
import { getConfig } from '@/lib/config';
import { log } from '@/lib/logger';
import { SESSION_COOKIE } from '@/lib/oidc';
import { isUuidV4, newRequestId } from '@/lib/requestId';
import { verifyPrincipal } from '@/lib/sessionCookie';
import type { SseEvent } from '@shared/sse';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SSE_HEADERS: HeadersInit = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no', // hint for any buffering proxies
};

export async function POST(request: NextRequest): Promise<Response> {
  const requestId = newRequestId();

  // 1. Session
  const cookie = request.cookies.get(SESSION_COOKIE)?.value;
  if (cookie === undefined || cookie.length === 0) {
    return singleErrorResponse(requestId, 'forbidden', 'not_authenticated', 401);
  }
  let principal;
  try {
    principal = await verifyPrincipal(cookie, getConfig().sessionSecret);
  } catch {
    return singleErrorResponse(requestId, 'forbidden', 'session_invalid', 401);
  }

  // 2. Session id from header OR mint a new one
  const sessionHeader = request.headers.get('x-session-id');
  const sessionId =
    sessionHeader !== null && isUuidV4(sessionHeader) ? sessionHeader : newRequestId();

  // 3. Parse body
  let message: string;
  try {
    const body = (await request.json()) as { message?: unknown };
    if (typeof body.message !== 'string' || body.message.length === 0) {
      return singleErrorResponse(requestId, 'bad_request', 'message_required', 400);
    }
    if (body.message.length > 16_384) {
      return singleErrorResponse(requestId, 'bad_request', 'message_too_long', 400);
    }
    message = body.message;
  } catch {
    return singleErrorResponse(requestId, 'bad_request', 'invalid_json', 400);
  }

  // 4. Fan in agent events → SSE frames, propagate client disconnect upstream
  const abort = new AbortController();
  request.signal.addEventListener('abort', () => abort.abort(), { once: true });

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const ev of streamChat({
          sessionId,
          userMessage: message,
          principal,
          requestId,
          signal: abort.signal,
        })) {
          controller.enqueue(encoder.encode(formatSseFrame(ev)));
        }
      } catch (err) {
        // Never leak backend detail to the browser, but DO log the full
        // shape — including `cause`, which Node attaches to fetch failures
        // (DNS / TCP / TLS) — so ops can correlate with Service Connect
        // health and DNS state.
        const e = err as Error & { cause?: unknown };
        log.error('chat.stream_failed', {
          req_id: requestId,
          reason: e.name,
          message: e.message,
          cause: e.cause === undefined ? undefined : String(e.cause),
        });
        const ev: SseEvent = {
          event: 'error',
          data: { code: 'internal', message: 'stream_failed' },
        };
        controller.enqueue(encoder.encode(formatSseFrame(ev)));
        const done: SseEvent = {
          event: 'done',
          data: { message_id: requestId, tokens_in: 0, tokens_out: 0 },
        };
        controller.enqueue(encoder.encode(formatSseFrame(done)));
      } finally {
        controller.close();
      }
    },
    cancel() {
      abort.abort();
    },
  });

  const headers = new Headers(SSE_HEADERS);
  headers.set('x-request-id', requestId);
  headers.set('x-session-id', sessionId);
  return new Response(stream, { status: 200, headers });
}

/**
 * For pre-stream failures, return a single SSE frame with the agreed error
 * code then a terminal `done`. This keeps the browser client simple: it only
 * ever reads SSE.
 */
function singleErrorResponse(
  requestId: string,
  code: 'forbidden' | 'bad_request' | 'internal',
  message: string,
  status: number,
): Response {
  const encoder = new TextEncoder();
  const frames =
    formatSseFrame({ event: 'error', data: { code, message } }) +
    formatSseFrame({
      event: 'done',
      data: { message_id: requestId, tokens_in: 0, tokens_out: 0 },
    });
  return new Response(encoder.encode(frames), {
    status,
    headers: { ...SSE_HEADERS, 'x-request-id': requestId },
  });
}
