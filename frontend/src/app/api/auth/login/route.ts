/**
 * GET /api/auth/login
 *
 * Kicks off the OIDC Authorization Code Grant + PKCE flow against Cognito
 * Hosted UI. Stores the `state` and PKCE `code_verifier` in short-lived
 * httpOnly cookies so the callback can validate them.
 *
 * Requirements: 5.1 (OIDC + PKCE), 6.12 (no secrets in logs).
 * Design refs:  §2.2, §5.6.
 */

import { NextResponse } from 'next/server';

import { COGNITO_COOKIE_TTL_SECONDS } from '@/lib/config';
import { log } from '@/lib/logger';
import {
  OIDC_STATE_COOKIE,
  PKCE_VERIFIER_COOKIE,
  buildAuthorizeUrl,
  pkceChallenge,
  randomUrlSafe,
} from '@/lib/oidc';

// Force the route to the Node.js runtime. Edge runtime would work but the
// Docker image is sized for one runtime only and we already use Node for the
// SSE proxy below.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  try {
    const state = randomUrlSafe(32);
    const codeVerifier = randomUrlSafe(48);
    const codeChallenge = await pkceChallenge(codeVerifier);
    const authorizeUrl = buildAuthorizeUrl({ state, codeChallenge });

    const res = NextResponse.redirect(authorizeUrl, { status: 302 });
    const cookieBase = {
      httpOnly: true,
      secure: true,
      sameSite: 'lax' as const,
      path: '/api/auth',
      maxAge: COGNITO_COOKIE_TTL_SECONDS,
    };
    res.cookies.set({ name: OIDC_STATE_COOKIE, value: state, ...cookieBase });
    res.cookies.set({ name: PKCE_VERIFIER_COOKIE, value: codeVerifier, ...cookieBase });
    return res;
  } catch (err) {
    log.error('oidc.login_failed', { reason: (err as Error).name });
    return NextResponse.redirect(new URL('/login?error=auth_failed', resolveBase()), {
      status: 302,
    });
  }
}

function resolveBase(): string {
  // Fall back to localhost for dev; production always sets APP_BASE_URL.
  return process.env.APP_BASE_URL ?? 'http://localhost:8080';
}
