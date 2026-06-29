/**
 * GET /api/auth/callback
 *
 * Completes the OIDC Authorization Code + PKCE flow. On success, sets the
 * signed session cookie carrying the principal claims and 302s to /chat.
 * On ANY failure, clears auth cookies and 302s to /login?error=auth_failed
 * — the error body is never rendered to the user and the failure reason is
 * only logged server-side (Requirement 5.5).
 */

import { NextRequest, NextResponse } from 'next/server';

import { SESSION_COOKIE_TTL_SECONDS, getConfig } from '@/lib/config';
import { log } from '@/lib/logger';
import {
  OIDC_STATE_COOKIE,
  PKCE_VERIFIER_COOKIE,
  SESSION_COOKIE,
  exchangeCode,
  verifyIdToken,
} from '@/lib/oidc';
import { signPrincipal } from '@/lib/sessionCookie';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Constant-time compare for state strings. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let acc = 0;
  for (let i = 0; i < a.length; i++) {
    acc |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return acc === 0;
}

function failureRedirect(baseUrl: string, reason: string): NextResponse {
  log.warn('oidc.callback_failed', { reason });
  const res = NextResponse.redirect(new URL('/login?error=auth_failed', baseUrl), {
    status: 302,
  });
  // Aggressively clear transient auth cookies; the real session cookie is
  // only set on the happy path so it can't exist at failure time.
  for (const name of [OIDC_STATE_COOKIE, PKCE_VERIFIER_COOKIE, SESSION_COOKIE]) {
    res.cookies.set({ name, value: '', path: '/', maxAge: 0 });
    res.cookies.set({ name, value: '', path: '/api/auth', maxAge: 0 });
  }
  return res;
}

export async function GET(request: NextRequest): Promise<Response> {
  const cfg = getConfig();
  const code = request.nextUrl.searchParams.get('code');
  const state = request.nextUrl.searchParams.get('state');

  if (code === null || state === null) {
    return failureRedirect(cfg.appBaseUrl, 'missing_params');
  }

  const stateCookie = request.cookies.get(OIDC_STATE_COOKIE)?.value ?? null;
  const verifierCookie = request.cookies.get(PKCE_VERIFIER_COOKIE)?.value ?? null;
  if (stateCookie === null || verifierCookie === null) {
    return failureRedirect(cfg.appBaseUrl, 'missing_cookie');
  }
  if (!constantTimeEqual(state, stateCookie)) {
    return failureRedirect(cfg.appBaseUrl, 'state_mismatch');
  }

  let claims;
  try {
    const tokens = await exchangeCode({ code, codeVerifier: verifierCookie });
    claims = await verifyIdToken(tokens.id_token);
  } catch (err) {
    return failureRedirect(cfg.appBaseUrl, `exchange_or_verify:${(err as Error).name}`);
  }

  let sessionJws: string;
  try {
    sessionJws = await signPrincipal(
      { sub: claims.sub, email: claims.email, roles: claims.roles },
      cfg.sessionSecret,
      { ttlSeconds: SESSION_COOKIE_TTL_SECONDS },
    );
  } catch (err) {
    return failureRedirect(cfg.appBaseUrl, `sign_session:${(err as Error).name}`);
  }

  const res = NextResponse.redirect(new URL('/chat', cfg.appBaseUrl), { status: 302 });
  // Wipe the transient OIDC cookies.
  for (const name of [OIDC_STATE_COOKIE, PKCE_VERIFIER_COOKIE]) {
    res.cookies.set({ name, value: '', path: '/api/auth', maxAge: 0 });
  }
  res.cookies.set({
    name: SESSION_COOKIE,
    value: sessionJws,
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_COOKIE_TTL_SECONDS,
  });
  log.info('oidc.callback_ok', { sub_hash: hashSub(claims.sub) });
  return res;
}

/**
 * Hash the sub so logs contain a stable correlation key without logging the
 * actual Cognito identifier. Non-cryptographic — logs are not a trust
 * boundary, but we still avoid leaking raw identity.
 */
function hashSub(sub: string): string {
  let h = 0;
  for (let i = 0; i < sub.length; i++) h = (Math.imul(31, h) + sub.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}
