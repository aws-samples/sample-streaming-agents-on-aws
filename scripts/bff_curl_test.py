"""End-to-end test of the deployed app via the public CloudFront URL.

Mints a Cognito-equivalent session cookie (HS256 JWS signed with the
shared session secret), POSTs `/api/chat/stream` with a single message,
and prints the streamed SSE frames as they arrive. Bypasses the OIDC
flow because we sign the cookie directly with the same secret the BFF's
`verifyPrincipal` uses.

Usage:
    AWS_DEFAULT_REGION=us-east-1 python scripts/bff_curl_test.py "Your question"
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import sys
import time
import uuid

import boto3
import certifi
import urllib3

REGION = "us-east-1"
APP_URL = "https://<your-cloudfront-domain>.cloudfront.net"
SECRET_ARN = (
    "arn:aws:secretsmanager:us-east-1:111122223333:secret:"
    "agentic-streaming-pattern/service-token-hmac-AbCdEf"
)
ISSUER = "agentic-streaming-pattern/bff"
AUDIENCE = "agentic-streaming-pattern/agent"


def _b64url(payload: bytes) -> str:
    return base64.urlsafe_b64encode(payload).rstrip(b"=").decode("ascii")


def _hs256_jws(claims: dict, secret: bytes) -> str:
    header = {"alg": "HS256", "typ": "JWT"}
    hb = _b64url(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    pb = _b64url(json.dumps(claims, separators=(",", ":")).encode("utf-8"))
    sig = hmac.new(secret, f"{hb}.{pb}".encode("ascii"), hashlib.sha256).digest()
    return f"{hb}.{pb}.{_b64url(sig)}"


def main() -> None:
    question = sys.argv[1] if len(sys.argv) > 1 else "Show me patient P-0001"

    sm = boto3.client("secretsmanager", region_name=REGION)
    secret_str = sm.get_secret_value(SecretId=SECRET_ARN)["SecretString"]
    secret = secret_str.encode("utf-8")

    now = int(time.time())
    claims = {
        "iss": ISSUER,
        "aud": AUDIENCE,
        "sub": "test-user-curl",
        "email": "curl-test@example.com",
        "roles": [],
        "iat": now,
        "exp": now + 600,
    }
    cookie_value = _hs256_jws(claims, secret)
    session_id = str(uuid.uuid4())

    body_bytes = json.dumps({"message": question}, separators=(",", ":")).encode("utf-8")

    url = f"{APP_URL}/api/chat/stream"
    headers = {
        "content-type": "application/json",
        "accept": "text/event-stream",
        "x-session-id": session_id,
        "cookie": f"__Host-session={cookie_value}",
    }

    print(f"POST {url}", flush=True)
    print(f"session_id={session_id}", flush=True)
    print("---", flush=True)

    http = urllib3.PoolManager(
        timeout=urllib3.Timeout(connect=10.0, read=120.0),
        cert_reqs="CERT_REQUIRED",
        ca_certs=certifi.where(),
    )
    resp = http.request("POST", url, body=body_bytes, headers=headers, preload_content=False)
    print(f"HTTP {resp.status}", flush=True)
    print(f"x-request-id={resp.headers.get('x-request-id')}", flush=True)
    print(f"content-type={resp.headers.get('content-type')}", flush=True)
    print("---", flush=True)
    try:
        for chunk in resp.stream(4096, decode_content=False):
            if not chunk:
                continue
            sys.stdout.write(chunk.decode("utf-8", errors="replace"))
            sys.stdout.flush()
    finally:
        resp.release_conn()


if __name__ == "__main__":
    main()
