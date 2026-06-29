/**
 * GET /api/auth/session
 *
 * Diagnostic endpoint that tells the caller whether the session cookie is
 * present and valid. Does NOT return the raw JWS — only the parsed claims.
 * Never returns a 500 body that contains exception detail.
 */

import { NextRequest, NextResponse } from 'next/server';

import { getConfig } from '@/lib/config';
import { SESSION_COOKIE } from '@/lib/oidc';
import { verifyPrincipal } from '@/lib/sessionCookie';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<Response> {
  const cookie = request.cookies.get(SESSION_COOKIE)?.value;
  if (cookie === undefined || cookie.length === 0) {
    return NextResponse.json({ authenticated: false });
  }
  try {
    const cfg = getConfig();
    const principal = await verifyPrincipal(cookie, cfg.sessionSecret);
    return NextResponse.json({ authenticated: true, principal });
  } catch {
    return NextResponse.json({ authenticated: false });
  }
}
