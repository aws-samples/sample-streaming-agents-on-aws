/**
 * Session cookie signing and verification.
 *
 * The session cookie is a compact HS256 JWS whose payload is the principal
 * claims the backend will later re-verify as the `X-Principal` header (Design
 * §3.2). Signing both the cookie and the agent header with the same
 * `SESSION_SECRET` keeps key management trivial — one secret rotates both.
 *
 * Design refs: §3.2, §5.6, §6.2.
 * Requirements: 5.2, 5.3, 5.4.
 */

import { SignJWT, jwtVerify } from 'jose';
import type { Principal } from '@shared/sse';

const ALG = 'HS256';
const ISSUER = 'agentic-streaming-pattern/bff';
const AUDIENCE = 'agentic-streaming-pattern/agent';

export type SignOptions = {
  /** Unix epoch seconds; defaults to now. */
  issuedAt?: number;
  /** Unix epoch seconds; defaults to issuedAt + ttlSeconds. */
  expiresAt?: number;
  /** Lifetime in seconds if `expiresAt` not supplied. Default 60 min. */
  ttlSeconds?: number;
};

/**
 * Sign a principal into a compact JWS. The payload is the canonical
 * `Principal` shape from the shared types — no extra claims, so the backend
 * verifier sees exactly what the OpenAPI spec documents.
 */
export async function signPrincipal(
  principal: Omit<Principal, 'iat' | 'exp'>,
  secret: Uint8Array,
  opts: SignOptions = {},
): Promise<string> {
  const now = opts.issuedAt ?? Math.floor(Date.now() / 1000);
  const exp = opts.expiresAt ?? now + (opts.ttlSeconds ?? 60 * 60);
  return new SignJWT({
    sub: principal.sub,
    email: principal.email,
    roles: principal.roles,
  })
    .setProtectedHeader({ alg: ALG, typ: 'JWT' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .sign(secret);
}

/**
 * Verify a compact JWS and return the contained `Principal`. Rejects on
 * tampered payload, expired token, wrong issuer/audience, or alg mismatch.
 */
export async function verifyPrincipal(token: string, secret: Uint8Array): Promise<Principal> {
  const { payload } = await jwtVerify(token, secret, {
    algorithms: [ALG],
    issuer: ISSUER,
    audience: AUDIENCE,
  });
  const sub = typeof payload.sub === 'string' ? payload.sub : null;
  const email = typeof payload.email === 'string' ? payload.email : null;
  const rolesRaw = payload.roles;
  const roles =
    Array.isArray(rolesRaw) && rolesRaw.every((r) => typeof r === 'string')
      ? (rolesRaw as string[])
      : null;
  const iat = typeof payload.iat === 'number' ? payload.iat : null;
  const exp = typeof payload.exp === 'number' ? payload.exp : null;
  if (sub === null || email === null || roles === null || iat === null || exp === null) {
    throw new Error('principal_shape_invalid');
  }
  return { sub, email, roles, iat, exp };
}
