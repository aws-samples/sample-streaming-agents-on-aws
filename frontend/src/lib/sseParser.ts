/**
 * Streaming SSE parser.
 *
 * Converts an async iterable of `Uint8Array` chunks (as produced by
 * `fetch().body`) into an async iterable of typed `SseEvent` values.
 *
 * The parser is chunk-boundary independent: given the same concatenated
 * byte stream it yields the same event sequence regardless of how the bytes
 * are split. This is exercised by `sseParser.property.test.ts` with
 * fast-check.
 *
 * SSE framing (per https://html.spec.whatwg.org/multipage/server-sent-events.html):
 *   - Records are separated by a blank line (`\n\n` or `\r\n\r\n`).
 *   - Within a record, lines are `\n`- or `\r\n`-terminated.
 *   - Each line is `field: value` where `field` ∈ {event, data, id, retry, <empty>}.
 *   - A line starting with `:` is a comment (used here for 15s keepalives).
 *   - `data:` lines are concatenated with `\n` for multi-line payloads.
 *
 * We only honour `event:` and `data:` — the contract in
 * `shared/openapi.yaml` doesn't use `id:` or `retry:`.
 */

import type { SseEvent } from '@shared/sse';

const LF = 0x0a;
const CR = 0x0d;

/**
 * Pure string-based frame splitter. Exposed for property tests that want to
 * exercise the field-parsing logic without the byte buffer state machine.
 */
export function parseSseFrame(raw: string): SseEvent | null {
  let eventName: string | null = null;
  const dataLines: string[] = [];
  // Normalise CRLF; the spec treats \r, \n, and \r\n identically.
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  for (const line of lines) {
    if (line.length === 0) continue;
    if (line.startsWith(':')) continue; // comment / keepalive
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    // Per spec: if value starts with a single space, strip it.
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') {
      eventName = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
    // `id:` / `retry:` intentionally ignored.
  }
  if (dataLines.length === 0) return null;
  const dataStr = dataLines.join('\n');
  if (eventName === null) return null;
  let data: unknown;
  try {
    data = JSON.parse(dataStr);
  } catch {
    return null;
  }
  // Trust the wire contract — the agent service is the only producer and is
  // schema-locked to `shared/openapi.yaml`. We cast to SseEvent after a light
  // shape check.
  if (typeof data !== 'object' || data === null) return null;
  return { event: eventName, data } as SseEvent;
}

/**
 * Split a byte buffer on SSE record boundaries (blank lines). Returns the
 * list of complete records and any trailing incomplete bytes.
 */
export function splitRecords(buf: Uint8Array): {
  records: string[];
  remainder: Uint8Array;
} {
  const records: string[] = [];
  let start = 0;
  for (let i = 0; i + 1 < buf.length; i++) {
    // Match `\n\n`
    if (buf[i] === LF && buf[i + 1] === LF) {
      records.push(new TextDecoder().decode(buf.slice(start, i)));
      start = i + 2;
      i = start - 1;
      continue;
    }
    // Match `\r\n\r\n`
    if (
      i + 3 < buf.length &&
      buf[i] === CR &&
      buf[i + 1] === LF &&
      buf[i + 2] === CR &&
      buf[i + 3] === LF
    ) {
      records.push(new TextDecoder().decode(buf.slice(start, i)));
      start = i + 4;
      i = start - 1;
    }
  }
  const remainder = buf.slice(start);
  return { records, remainder };
}

/**
 * Parse an async iterable of byte chunks into an async iterable of events.
 * Consumes the input fully; stops when the source is exhausted.
 */
export async function* parseSseStream(chunks: AsyncIterable<Uint8Array>): AsyncIterable<SseEvent> {
  let buf = new Uint8Array(0);
  for await (const chunk of chunks) {
    const merged = new Uint8Array(buf.length + chunk.length);
    merged.set(buf, 0);
    merged.set(chunk, buf.length);
    buf = merged;
    const { records, remainder } = splitRecords(buf);
    buf = remainder;
    for (const record of records) {
      const ev = parseSseFrame(record);
      if (ev !== null) yield ev;
    }
  }
  // Flush a trailing record if the producer forgot the final blank line.
  if (buf.length > 0) {
    const tail = new TextDecoder().decode(buf);
    const ev = parseSseFrame(tail);
    if (ev !== null) yield ev;
  }
}
