/**
 * GET /api/healthz
 *
 * Liveness probe for the frontend container. Matches the agent service's
 * `/healthz` shape (see `shared/openapi.yaml`) so tooling can treat both
 * health endpoints uniformly.
 */

import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(): Response {
  return NextResponse.json(
    {
      status: 'ok',
      version: process.env.APP_VERSION ?? 'dev',
    },
    { status: 200 },
  );
}
