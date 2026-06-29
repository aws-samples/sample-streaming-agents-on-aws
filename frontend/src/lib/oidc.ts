/**
 * Minimal Cognito OIDC helpers — PKCE, state, token exchange, ID-token
 * verification. We hand-roll this instead of pulling `next-auth` because
 * the value of this pattern is clarity, not feature breadth.
 *
 * Design refs: §5.6 (Cognito config), §2.2 (auth flow).
 * Requirements: 5.1, 5.2, 5.6.
 */

import { createRemoteJWKSet, jwtVerify } from 'jose';

import { getConfig } from './config';

/** Auth cookies used only during the OIDC round-trip (5-minute TTL). */
export const PKCE_VERIFIER_COOKIE = 'oidc-verifier';
export const OIDC_STATE_COOKIE = 'oidc-state';
/** The session cookie set after a successful callback. */
export const SESSION_COOKIE = '__Host-session';

/** Base64-url encode a byte array (no padding). */
export function base64urlEncode(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Generate a cryptographically random URL-safe string of `bytes` entropy. */
export function randomUrlSafe(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64urlEncode(buf);
}

/** PKCE S256 challenge of the given verifier. */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64urlEncode(new Uint8Array(digest));
}

/** Build the authorize URL for Cognito Hosted UI. */
export function buildAuthorizeUrl(params: { state: string; codeChallenge: string }): string {
  const cfg = getConfig();
  const url = new URL(`https://${cfg.cognito.domain}/oauth2/authorize`);
  url.searchParams.set('client_id', cfg.cognito.clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('redirect_uri', `${cfg.appBaseUrl}/api/auth/callback`);
  url.searchParams.set('state', params.state);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

/** Build the logout URL for Cognito. */
export function buildLogoutUrl(): string {
  const cfg = getConfig();
  const url = new URL(`https://${cfg.cognito.domain}/logout`);
  url.searchParams.set('client_id', cfg.cognito.clientId);
  url.searchParams.set('logout_uri', `${cfg.appBaseUrl}/`);
  return url.toString();
}

export type TokenExchangeResult = {
  id_token: string;
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type: 'Bearer';
};

/**
 * Exchange an authorization code for tokens. Uses HTTP Basic auth per the
 * Cognito recommendation when a client secret is configured.
 */
export async function exchangeCode(params: {
  code: string;
  codeVerifier: string;
}): Promise<TokenExchangeResult> {
  const cfg = getConfig();
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: cfg.cognito.clientId,
    code: params.code,
    redirect_uri: `${cfg.appBaseUrl}/api/auth/callback`,
    code_verifier: params.codeVerifier,
  });
  const basic = btoa(`${cfg.cognito.clientId}:${cfg.cognito.clientSecret}`);
  const res = await fetch(`https://${cfg.cognito.domain}/oauth2/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: `Basic ${basic}`,
      accept: 'application/json',
    },
    body: body.toString(),
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`token_exchange_failed_${res.status}`);
  }
  return (await res.json()) as TokenExchangeResult;
}

type CognitoIdTokenClaims = {
  sub: string;
  email?: string;
  'cognito:username'?: string;
  'cognito:groups'?: string[];
  aud?: string;
  iss?: string;
  exp: number;
  iat: number;
};

let cachedJwks: ReturnType<typeof createRemoteJWKSet> | null = null;

function getJwks(): ReturnType<typeof createRemoteJWKSet> {
  if (cachedJwks) return cachedJwks;
  const cfg = getConfig();
  const issuer = `https://cognito-idp.${cfg.cognito.region}.amazonaws.com/${cfg.cognito.userPoolId}`;
  cachedJwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), {
    cacheMaxAge: 60 * 60 * 1000, // 1 hour — matches spec
  });
  return cachedJwks;
}

/** Verify the ID token and extract the minimum claims we care about. */
export async function verifyIdToken(idToken: string): Promise<{
  sub: string;
  email: string;
  roles: string[];
  iat: number;
  exp: number;
}> {
  const cfg = getConfig();
  const issuer = `https://cognito-idp.${cfg.cognito.region}.amazonaws.com/${cfg.cognito.userPoolId}`;
  const { payload } = await jwtVerify(idToken, getJwks(), {
    issuer,
    audience: cfg.cognito.clientId,
    algorithms: ['RS256'],
  });
  const claims = payload as CognitoIdTokenClaims;
  const sub = claims.sub;
  const email =
    typeof claims.email === 'string' && claims.email.length > 0
      ? claims.email
      : (claims['cognito:username'] ?? sub);
  const roles = Array.isArray(claims['cognito:groups']) ? claims['cognito:groups'] : [];
  return {
    sub,
    email,
    roles,
    iat: claims.iat,
    exp: claims.exp,
  };
}

/**
 * Intentional test-only hook. Clears the cached JWKS so unit tests that swap
 * env vars don't hit a stale remote set.
 */
export function __resetJwksForTests(): void {
  cachedJwks = null;
}
