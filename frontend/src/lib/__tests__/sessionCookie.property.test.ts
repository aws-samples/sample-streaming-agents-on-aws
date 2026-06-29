// @vitest-environment node
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { signPrincipal, verifyPrincipal } from '../sessionCookie';

/**
 * Property tests for session cookie signing + verification.
 * Validates: Requirements 5.2, 5.4.
 */

function principalArb(): fc.Arbitrary<{
  sub: string;
  email: string;
  roles: string[];
}> {
  return fc.record({
    sub: fc.uuidV(4),
    email: fc
      .tuple(
        fc.string({ minLength: 1, maxLength: 8 }).filter((s) => /^[a-z0-9]+$/i.test(s)),
        fc.string({ minLength: 3, maxLength: 8 }).filter((s) => /^[a-z]+$/i.test(s)),
      )
      .map(([user, domain]) => `${user}@${domain}.example`),
    roles: fc.array(
      fc.string({ minLength: 1, maxLength: 8 }).filter((s) => /^[a-z_]+$/i.test(s)),
      { maxLength: 4 },
    ),
  });
}

function secretArb(): fc.Arbitrary<Uint8Array> {
  // 32–64 bytes of entropy — matches the Secrets Manager generator.
  return fc.uint8Array({ minLength: 32, maxLength: 64 }).map((arr) => Uint8Array.from(arr));
}

describe('sessionCookie property tests', () => {
  it('sign-then-verify round-trips for any valid principal + secret', async () => {
    await fc.assert(
      fc.asyncProperty(principalArb(), secretArb(), async (p, secret) => {
        const now = Math.floor(Date.now() / 1000);
        const token = await signPrincipal(p, secret, {
          issuedAt: now,
          expiresAt: now + 3600,
        });
        const recovered = await verifyPrincipal(token, secret);
        expect(recovered.sub).toBe(p.sub);
        expect(recovered.email).toBe(p.email);
        expect(recovered.roles).toEqual(p.roles);
        expect(recovered.iat).toBe(now);
        expect(recovered.exp).toBe(now + 3600);
      }),
      { numRuns: 30 },
    );
  });

  it('rejects tampered tokens (any single-char mutation in the payload)', async () => {
    await fc.assert(
      fc.asyncProperty(
        principalArb(),
        secretArb(),
        fc.nat({ max: 200 }),
        async (p, secret, mutIdx) => {
          const token = await signPrincipal(p, secret);
          // Walk the payload segment (second dot-delimited chunk) and flip a char.
          const parts = token.split('.');
          if (parts.length !== 3 || parts[1]!.length < 4) return;
          const payload = parts[1]!;
          const idx = mutIdx % payload.length;
          const origChar = payload.charCodeAt(idx);
          // Cycle through the base64url alphabet deterministically.
          const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
          let replacement = alpha[(origChar + 7) % alpha.length]!;
          if (replacement.charCodeAt(0) === origChar) {
            replacement = alpha[(origChar + 11) % alpha.length]!;
          }
          const tampered = `${parts[0]!}.${payload.slice(0, idx)}${replacement}${payload.slice(idx + 1)}.${parts[2]!}`;
          if (tampered === token) return;
          await expect(verifyPrincipal(tampered, secret)).rejects.toBeInstanceOf(Error);
        },
      ),
      { numRuns: 30 },
    );
  });

  it('rejects expired tokens', async () => {
    const p = { sub: 'u', email: 'u@e.example', roles: [] };
    const secret = new Uint8Array(32).fill(7);
    const past = Math.floor(Date.now() / 1000) - 7200;
    const token = await signPrincipal(p, secret, {
      issuedAt: past,
      expiresAt: past + 3600, // expired an hour ago
    });
    await expect(verifyPrincipal(token, secret)).rejects.toBeInstanceOf(Error);
  });
});
