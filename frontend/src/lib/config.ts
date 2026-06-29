/**
 * Runtime configuration loader.
 *
 * All secrets and configuration come from environment variables at process
 * start. Phase 7 wires ECS `secrets` (Secrets Manager) to inject these at
 * task-start time; for local dev `.env.local` works.
 *
 * Design references: §5.1 (no hardcoded credentials), §5.6 (Cognito config),
 *                    §3.2 (BFF↔agent HMAC + JWS secrets).
 */

export type AppConfig = {
  readonly cognito: {
    readonly userPoolId: string;
    readonly clientId: string;
    readonly clientSecret: string;
    readonly domain: string; // e.g. "myapp.auth.ap-southeast-1.amazoncognito.com"
    readonly region: string;
  };
  readonly appBaseUrl: string;
  readonly agentInternalUrl: string;
  /** HMAC key (bytes) used to sign the session cookie + outbound X-Principal JWS. */
  readonly sessionSecret: Uint8Array;
  /** HMAC key (bytes) used to sign the outbound X-Service-Token. */
  readonly serviceTokenSecret: Uint8Array;
};

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return v;
}

function secretBytes(name: string): Uint8Array {
  const v = required(name);
  // Secrets Manager generates ASCII secrets; treat them as UTF-8. We do NOT
  // hex-decode because the shared secret is a password-style string in SM.
  const bytes = new TextEncoder().encode(v);
  if (bytes.length < 32) {
    throw new Error(`Secret ${name} must be at least 32 bytes of entropy`);
  }
  return bytes;
}

let cached: AppConfig | null = null;

export function getConfig(): AppConfig {
  if (cached) return cached;
  cached = {
    cognito: {
      userPoolId: required('COGNITO_USER_POOL_ID'),
      clientId: required('COGNITO_CLIENT_ID'),
      clientSecret: required('COGNITO_CLIENT_SECRET'),
      // Cognito Hosted UI domain - bare host, no scheme. The CDK passes
      // `userPoolDomain.baseUrl()` which returns `https://<host>`, so we
      // strip the scheme here. `oidc.ts` always prepends `https://` when
      // it builds URLs.
      domain: required('COGNITO_DOMAIN').replace(/^https?:\/\//, ''),
      region: required('COGNITO_REGION'),
    },
    appBaseUrl: required('APP_BASE_URL').replace(/\/$/, ''),
    agentInternalUrl: required('AGENT_INTERNAL_URL').replace(/\/$/, ''),
    sessionSecret: secretBytes('SESSION_SECRET'),
    serviceTokenSecret: secretBytes('SERVICE_TOKEN_SECRET'),
  };
  return cached;
}

/** For tests only. Clears the cached config. */
export function __resetConfigForTests(): void {
  cached = null;
}

/**
 * Partial config used by routes that only need some of the env. Surfaces a
 * clear error at first use rather than process start — makes the Dockerfile
 * start-up deterministic even when a secret is missing, at the cost of a
 * runtime 500 on the affected route (acceptable for a reference pattern).
 */
export const COGNITO_COOKIE_TTL_SECONDS = 300; // 5 min — login-flow cookies
export const SESSION_COOKIE_TTL_SECONDS = 60 * 60; // 60 min — post-login cookie
