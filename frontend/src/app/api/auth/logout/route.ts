/**
 * GET /api/auth/logout
 *
 * Clears the session cookie and 302s to Cognito's logout endpoint so the
 * user's Hosted UI session is also terminated (Requirement 5.1 — a full
 * sign-out flow, not a BFF-only cookie drop).
 */

import { NextResponse } from 'next/server';

import { log } from '@/lib/logger';
import {
  OIDC_STATE_COOKIE,
  PKCE_VERIFIER_COOKIE,
  SESSION_COOKIE,
  buildLogoutUrl,
} from '@/lib/oidc';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  try {
    const res = NextResponse.redirect(buildLogoutUrl(), { status: 302 });
    res.cookies.set({ name: SESSION_COOKIE, value: '', path: '/', maxAge: 0 });
    for (const name of [OIDC_STATE_COOKIE, PKCE_VERIFIER_COOKIE]) {
      res.cookies.set({ name, value: '', path: '/api/auth', maxAge: 0 });
    }
    log.info('oidc.logout_ok', {});
    return res;
  } catch (err) {
    log.error('oidc.logout_failed', { reason: (err as Error).name });
    // Fall back to a local clear so the user isn't stranded.
    const res = NextResponse.redirect(
      new URL('/', process.env.APP_BASE_URL ?? 'http://localhost:8080'),
      {
        status: 302,
      },
    );
    res.cookies.set({ name: SESSION_COOKIE, value: '', path: '/', maxAge: 0 });
    return res;
  }
}
