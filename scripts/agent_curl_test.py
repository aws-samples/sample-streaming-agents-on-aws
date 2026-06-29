"""One-off test helper: mint X-Service-Token + X-Principal JWS so we can
curl the agent's /invoke-streaming endpoint from inside the container and
verify the agent's full path (auth -> tools -> Bedrock -> SSE) works.

Usage:
    AWS_DEFAULT_REGION=us-east-1 python scripts/agent_curl_test.py "Your question"

Outputs lines that can be eval'd or copy-pasted into an `aws ecs
execute-command` curl invocation:

    BODY=...
    SERVICE_TOKEN=v1.<ts>.<hex>
    PRINCIPAL=<jws>
    SESSION_ID=<uuid>
    REQ_ID=<uuid>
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

REGION = "us-east-1"
SECRET_ARN = (
    "arn:aws:secretsmanager:us-east-1:111122223333:secret:"
    "agentic-streaming-pattern/service-token-hmac-AbCdEf"
)


def _b64url(payload: bytes) -> str:
    return base64.urlsafe_b64encode(payload).rstrip(b"=").decode("ascii")


def main() -> None:
    question = sys.argv[1] if len(sys.argv) > 1 else "Show me patient P-0001"

    sm = boto3.client("secretsmanager", region_name=REGION)
    secret_str = sm.get_secret_value(SecretId=SECRET_ARN)["SecretString"]
    secret = secret_str.encode("utf-8")

    body_bytes = json.dumps({"message": question}, separators=(",", ":")).encode("utf-8")

    # X-Service-Token: v1.<ts>.<hex64>
    ts = str(int(time.time()))
    body_hash = hashlib.sha256(body_bytes).hexdigest()
    mac = hmac.new(secret, f"{ts}.{body_hash}".encode("ascii"), hashlib.sha256).hexdigest()
    service_token = f"v1.{ts}.{mac}"

    # X-Principal: HS256 JWS over a Principal claim
    now = int(time.time())
    claims = {
        "sub": "test-user-curl",
        "email": "curl-test@example.com",
        "roles": [],
        "iat": now,
        "exp": now + 300,
    }
    header = {"alg": "HS256", "typ": "JWT"}
    hb = _b64url(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    pb = _b64url(json.dumps(claims, separators=(",", ":")).encode("utf-8"))
    sig = hmac.new(secret, f"{hb}.{pb}".encode("ascii"), hashlib.sha256).digest()
    sb = _b64url(sig)
    jws = f"{hb}.{pb}.{sb}"

    session_id = str(uuid.uuid4())
    req_id = str(uuid.uuid4())

    print(f"BODY={body_bytes.decode('utf-8')}")
    print(f"SERVICE_TOKEN={service_token}")
    print(f"PRINCIPAL={jws}")
    print(f"SESSION_ID={session_id}")
    print(f"REQ_ID={req_id}")


if __name__ == "__main__":
    main()
