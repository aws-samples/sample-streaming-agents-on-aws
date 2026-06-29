// @vitest-environment node
//
// jsdom's crypto polyfill does not expose `crypto.subtle` — the HMAC / SHA-256
// calls below run through Web Crypto which is only available on the Node
// environment in Vitest. This pragma keeps the tests aligned with how the
// code actually runs on the server.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { buildServiceToken, constantTimeEqualHex, verifyServiceToken } from '../hmac';

/**
 * Property tests for the X-Service-Token HMAC builder and local verifier.
 * Validates: Requirement 5.3, Design §7.1, §8.2.
 */

function secretArb(): fc.Arbitrary<Uint8Array> {
  return fc.uint8Array({ minLength: 32, maxLength: 64 }).map((arr) => Uint8Array.from(arr));
}

describe('hmac property tests', () => {
  it('build then verify round-trips for any finite body bytes', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 0, maxLength: 1024 }),
        secretArb(),
        fc.integer({ min: 1_700_000_000, max: 2_000_000_000 }),
        async (bodyArr, secret, now) => {
          const body = Uint8Array.from(bodyArr);
          const token = await buildServiceToken(body, secret, now);
          expect(token).toMatch(/^v1\.\d{10}\.[0-9a-f]{64}$/);
          const ok = await verifyServiceToken(token, body, secret, now);
          expect(ok).toBe(true);
        },
      ),
      { numRuns: 40 },
    );
  });

  it('flipping any bit in the body invalidates the token', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 1, maxLength: 256 }),
        secretArb(),
        fc.nat({ max: 2048 }),
        async (bodyArr, secret, mutSeed) => {
          const body = Uint8Array.from(bodyArr);
          const now = 1_700_000_000;
          const token = await buildServiceToken(body, secret, now);

          // Flip a deterministic bit.
          const tampered = new Uint8Array(body);
          const byteIdx = mutSeed % tampered.length;
          const bitIdx = (mutSeed >> 3) & 7;
          tampered[byteIdx] = tampered[byteIdx]! ^ (1 << bitIdx);

          const ok = await verifyServiceToken(token, tampered, secret, now);
          expect(ok).toBe(false);
        },
      ),
      { numRuns: 40 },
    );
  });

  it('rejects tokens outside the ±60s replay window', async () => {
    const body = new TextEncoder().encode('{"message":"hi"}');
    const secret = new Uint8Array(32).fill(9);
    const signedAt = 1_700_000_000;
    const token = await buildServiceToken(body, secret, signedAt);
    expect(await verifyServiceToken(token, body, secret, signedAt + 61)).toBe(false);
    expect(await verifyServiceToken(token, body, secret, signedAt - 61)).toBe(false);
    expect(await verifyServiceToken(token, body, secret, signedAt + 59)).toBe(true);
  });

  it('rejects malformed token formats', async () => {
    const body = new Uint8Array(0);
    const secret = new Uint8Array(32).fill(5);
    const now = 1_700_000_000;
    for (const bad of [
      '',
      'not-a-token',
      'v1.abcdefg.0000',
      `v2.${now}.${'0'.repeat(64)}`,
      `v1.${now}.${'g'.repeat(64)}`,
    ]) {
      expect(await verifyServiceToken(bad, body, secret, now)).toBe(false);
    }
  });

  it('constantTimeEqualHex is symmetric and agrees with ===', () => {
    fc.assert(
      fc.property(
        fc.hexaString({ minLength: 0, maxLength: 64 }),
        fc.hexaString({ minLength: 0, maxLength: 64 }),
        (a, b) => {
          const result = constantTimeEqualHex(a, b);
          expect(result).toBe(a === b);
        },
      ),
      { numRuns: 200 },
    );
  });
});
