/**
 * HMAC-SHA256 service token builder + verifier.
 *
 * Format (Design §7.1 / §8.2 / shared/openapi.yaml):
 *   X-Service-Token: v1.<ts>.<hex64>
 *     where <ts>   = 10-digit epoch seconds
 *           <hex64> = lowercase hex SHA256-HMAC of `${ts}.${sha256_hex(body)}`
 *                     keyed by the shared secret.
 *
 * A ±60-second replay window is enforced at the backend. On the BFF side we
 * simply sign with the current clock.
 *
 * This file deliberately relies on the Web Crypto API (available in Node 20
 * runtime via `globalThis.crypto`) rather than `node:crypto`, so it also
 * works in edge / workerd contexts if the pattern ever moves off Fargate.
 */

const TOKEN_REGEX = /^v1\.(\d{10})\.([0-9a-f]{64})$/;

/**
 * Resolve a Web Crypto subtle implementation. Node 18+ and browsers both
 * expose `globalThis.crypto.subtle`, but some test runners (Vitest's node
 * pool in particular) start with an empty global `crypto`. Fall back to
 * `node:crypto`'s `webcrypto` export so the module works in every context
 * the BFF may execute in.
 */
async function getSubtle(): Promise<SubtleCrypto> {
  const g = globalThis as { crypto?: { subtle?: SubtleCrypto } };
  if (g.crypto?.subtle !== undefined) return g.crypto.subtle;
  const nodeCrypto = (await import('node:crypto')) as unknown as {
    webcrypto: { subtle: SubtleCrypto };
  };
  return nodeCrypto.webcrypto.subtle;
}

function bytesToHex(buf: ArrayBuffer): string {
  const view = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < view.length; i++) {
    out += view[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  const subtle = await getSubtle();
  const digest = await subtle.digest('SHA-256', data);
  return bytesToHex(digest);
}

async function hmacSha256Hex(key: Uint8Array, data: string): Promise<string> {
  const subtle = await getSubtle();
  const cryptoKey = await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
  const sig = await subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(data));
  return bytesToHex(sig);
}

/** Build the `X-Service-Token` header for the given request body. */
export async function buildServiceToken(
  body: Uint8Array,
  secret: Uint8Array,
  /** Epoch seconds; injected for deterministic testing. */
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const ts = nowSec.toString();
  const bodyHash = await sha256Hex(body);
  const mac = await hmacSha256Hex(secret, `${ts}.${bodyHash}`);
  return `v1.${ts}.${mac}`;
}

/**
 * Constant-time equality for two hex strings of equal length.
 * Returns false for different-length inputs (length is not a secret here,
 * so early-out is acceptable).
 */
export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let acc = 0;
  for (let i = 0; i < a.length; i++) {
    acc |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return acc === 0;
}

/**
 * Local verifier for the property tests. The authoritative verifier lives
 * in `backend/app/auth.py`; keeping a TS twin makes round-trip testing
 * possible without standing up the Python service.
 */
export async function verifyServiceToken(
  token: string,
  body: Uint8Array,
  secret: Uint8Array,
  nowSec: number = Math.floor(Date.now() / 1000),
  skewSec = 60,
): Promise<boolean> {
  const m = TOKEN_REGEX.exec(token);
  if (!m) return false;
  const ts = Number.parseInt(m[1]!, 10);
  const mac = m[2]!;
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(nowSec - ts) > skewSec) return false;
  const bodyHash = await sha256Hex(body);
  const expected = await hmacSha256Hex(secret, `${ts}.${bodyHash}`);
  return constantTimeEqualHex(expected, mac);
}
