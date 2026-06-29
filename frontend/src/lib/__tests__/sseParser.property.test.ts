import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { parseSseStream, splitRecords } from '../sseParser';
import type { SseEvent } from '@shared/sse';

/**
 * Property tests for the SSE parser.
 * Validates: Requirements 3.1, 9.1.
 */

const encoder = new TextEncoder();

/** Serialize an event the way the agent + BFF produce SSE frames. */
function serializeEvent(ev: SseEvent): string {
  return `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`;
}

/** fast-check arbitrary producing the subset of SseEvent we need to test. */
function sseEventArb(): fc.Arbitrary<SseEvent> {
  const delta: fc.Arbitrary<SseEvent> = fc
    .string({ minLength: 0, maxLength: 32 })
    .map((text) => ({ event: 'delta', data: { text } }));
  const done: fc.Arbitrary<SseEvent> = fc
    .record({
      message_id: fc.uuidV(4),
      tokens_in: fc.nat({ max: 1000 }),
      tokens_out: fc.nat({ max: 1000 }),
    })
    .map((data) => ({ event: 'done', data }));
  const toolCall: fc.Arbitrary<SseEvent> = fc
    .record({
      name: fc.string({ minLength: 1, maxLength: 16 }).filter((s) => /^[a-z_][a-z0-9_]*$/i.test(s)),
      args: fc.dictionary(fc.string({ minLength: 1, maxLength: 8 }), fc.integer(), {
        maxKeys: 3,
      }),
    })
    .map((data) => ({ event: 'tool_call', data }));
  return fc.oneof(delta, done, toolCall);
}

/** Deterministic arbitrary for byte offsets that split a buffer. */
function splitPointsArb(totalLen: number): fc.Arbitrary<number[]> {
  if (totalLen <= 1) return fc.constant([]);
  return fc
    .array(fc.integer({ min: 1, max: totalLen - 1 }), { maxLength: Math.min(8, totalLen) })
    .map((arr) => Array.from(new Set(arr)).sort((a, b) => a - b));
}

async function collect(iter: AsyncIterable<SseEvent>): Promise<SseEvent[]> {
  const out: SseEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe('sseParser property tests', () => {
  it('round-trips arbitrary SSE event sequences regardless of chunk boundaries', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(sseEventArb(), { minLength: 1, maxLength: 12 }),
        fc.nat({ max: 16 }),
        async (events, splitSeed) => {
          const concatenated = events.map(serializeEvent).join('');
          const bytes = encoder.encode(concatenated);
          const splitPoints = await fc.sample(splitPointsArb(bytes.length), {
            numRuns: 1,
            seed: splitSeed,
          })[0]!;
          // Break the buffer on the split points.
          const chunks: Uint8Array[] = [];
          let prev = 0;
          for (const p of splitPoints) {
            chunks.push(bytes.slice(prev, p));
            prev = p;
          }
          chunks.push(bytes.slice(prev));

          async function* source(): AsyncIterable<Uint8Array> {
            for (const c of chunks) yield c;
          }

          const parsed = await collect(parseSseStream(source()));
          expect(parsed).toEqual(events);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('ignores SSE comment lines (the 15s keepalive frames)', async () => {
    const raw = `: keepalive\n\nevent: delta\ndata: {"text":"hello"}\n\n: another\n\n`;
    async function* source(): AsyncIterable<Uint8Array> {
      yield encoder.encode(raw);
    }
    const parsed = await collect(parseSseStream(source()));
    expect(parsed).toEqual([{ event: 'delta', data: { text: 'hello' } }]);
  });

  it('splitRecords leaves a trailing partial record as the remainder', () => {
    const buf = encoder.encode('event: delta\ndata: {"text":"a"}\n\nevent: delta\ndata: {"text":"');
    const { records, remainder } = splitRecords(buf);
    expect(records).toHaveLength(1);
    expect(remainder.length).toBeGreaterThan(0);
  });
});
