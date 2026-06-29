# Architecture

High-level design of the Agentic Streaming Pattern — the scannable version.

> **Looking for the target-architecture diagram?** See [`diagrams/design/architecture.drawio`](./diagrams/design/architecture.drawio) for the editable source (open in draw.io desktop or app.diagrams.net), or [`diagrams/design/architecture.jpg`](./diagrams/design/architecture.jpg) for the rendered image.

## 1. Topology

```mermaid
graph TB
    Browser["Browser<br/>(HTTPS only)"]

    subgraph AWS["AWS account / region"]
        subgraph Edge["Edge"]
            CF["CloudFront<br/>TLS 1.2+"]
            Cognito["Cognito User Pool<br/>+ Hosted UI"]
            ALB["Public ALB<br/>HTTP:8080 (CF origin)"]
        end

        subgraph VPC["VPC (2 AZs, 1 NAT GW)"]
            subgraph Public["Public subnets"]
                ALBNodes["ALB ENIs + NAT GW"]
            end

            subgraph Private["Private-with-egress subnets"]
                FE["ECS Fargate: frontend<br/>Next.js 14 BFF + UI"]
                AG["ECS Fargate: agent<br/>Strands + FastAPI"]
            end

            subgraph Endpoints["Strategic VPC endpoints"]
                GW["Gateway: DynamoDB, S3"]
                IF["Interface: Bedrock Runtime,<br/>Secrets Manager"]
            end
        end

        subgraph Data["Managed services"]
            DDB["DynamoDB (on-demand, PITR, SSE-KMS)<br/>Sessions, Messages, 5 domain tables"]
            Bedrock["Amazon Bedrock<br/>Claude Sonnet"]
            SM["Secrets Manager<br/>HMAC secret, Cognito client secret"]
            ECR["ECR (scan-on-push, immutable)"]
            CW["CloudWatch Logs + Metrics<br/>(KMS, 30d)"]
        end
    end

    Browser -- "HTTPS 443" --> CF
    CF -- "HTTP 8080" --> ALB
    Browser -- "OIDC" --> Cognito
    Cognito -- "code + PKCE" --> ALB
    ALB --> FE
    FE -- "HMAC + signed JWS<br/>via Cloud Map DNS<br/>agent.asp.internal:8080" --> AG
    AG --> IF --> Bedrock
    AG --> IF --> SM
    AG --> GW --> DDB
    FE -- "via NAT" --> Cognito
    ECR -.->|pull via NAT| FE
    ECR -.->|pull via NAT| AG
```

Services run in **private-with-egress subnets** behind a single NAT Gateway. Sensitive traffic (Bedrock inference, Secrets Manager reads, DynamoDB I/O, S3 access) routes through VPC endpoints and never touches the NAT. Other AWS API traffic (ECR image pulls, CloudWatch Logs, Cognito token exchange) egresses through the NAT on public AWS endpoints. The one public surface is the ALB (accessed via CloudFront in the default POC mode, or directly via HTTPS in custom-domain mode).

## 2. Request flow — first message in a new session

```mermaid
sequenceDiagram
    autonumber
    participant U as User
    participant ALB as Public ALB
    participant BFF as Next.js BFF
    participant Cog as Cognito
    participant AG as Agent
    participant DDB as DynamoDB
    participant BR as Bedrock

    U->>BFF: GET / (via ALB)
    BFF-->>U: 302 /api/auth/login
    U->>Cog: Hosted UI (code + PKCE)
    Cog-->>BFF: code via callback
    BFF->>Cog: token exchange
    BFF->>BFF: verify ID token vs JWKS
    BFF-->>U: Set-Cookie: session (httpOnly, Secure, SameSite=Lax)

    U->>BFF: POST /api/chat/stream {message}
    BFF->>AG: POST /invoke-streaming/{sid}<br/>X-Service-Token (HMAC)<br/>X-Principal (signed JWS)
    AG->>AG: verify HMAC (constant-time) + JWS + ±60s skew
    AG->>DDB: Query Messages by session_id (last N)
    AG->>BR: InvokeModelWithResponseStream
    loop tool-use loop
        BR-->>AG: text / tool_use deltas
        AG->>DDB: GetItem / Query (tier-1 tools)
        AG->>AG: numpy / scipy (tier-2 analytics)
        AG->>BR: tool_result
        BR-->>AG: text deltas
        AG-->>BFF: SSE: delta | tool_call | tool_result
        BFF-->>U: SSE passthrough
    end
    AG->>DDB: PutItem Message (idempotent on message_id)
    AG-->>BFF: SSE: done
    BFF-->>U: SSE: done
```

Key behaviours:

- **Cloud Map DNS**, not public ALB routing, carries BFF → agent. The agent is never reachable from the Internet. Cloud Map registers agent task IPs as A records in a private DNS zone (`asp.internal`), so the frontend resolves `agent.asp.internal` via VPC DNS.
- **HMAC + signed JWS**: the BFF adds an HMAC-SHA256 of `ts.sha256(body)` over a Secrets-Manager-backed shared secret, plus a compact JWS carrying the `sub`, `email`, `roles`, `iat`, `exp`. The agent verifies both with constant-time comparison and a ±60s replay window.
- **Idempotent writes**: `Messages.PutItem` uses `attribute_not_exists(message_id)` so retries are safe.
- **Streaming passthrough**: the BFF does not buffer. Tokens leave the agent, hit the ALB, and reach the browser as SSE events with no store-and-forward.

## 3. Components

|   # | Component         | Runtime                                           | Purpose                                      | Lives in                                       |
| --: | ----------------- | ------------------------------------------------- | -------------------------------------------- | ---------------------------------------------- |
|   1 | Frontend BFF + UI | Next.js 14 on Node 20 Fargate                     | Chat UI, OIDC termination, SSE proxy         | `frontend/`                                    |
|   2 | Agent             | Strands + FastAPI on Python 3.12 Fargate          | Tool-use loop, streaming, persistence        | `backend/`                                     |
|   3 | Data              | DynamoDB (7 tables, on-demand, PITR)              | Sessions / Messages + domain                 | `infra/lib/data-stack.ts`                      |
|   4 | Identity          | Cognito User Pool + Hosted UI                     | End-user auth                                | `infra/lib/identity-stack.ts`                  |
|   5 | Edge              | Public ALB + ACM cert                             | TLS termination, host routing                | `infra/lib/edge-stack.ts`                      |
|   6 | Secrets           | Secrets Manager                                   | HMAC + Cognito client secret                 | `infra/lib/identity-stack.ts`                  |
|   7 | Observability     | CloudWatch logs, metrics, dashboards, alarms, SNS | Structured logs + p95 / 5xx / throttle views | `infra/lib/observability-stack.ts`             |
|   8 | Images            | ECR (scan-on-push, immutable, KMS)                | Frontend + agent container images            | `infra/lib/ecr-stack.ts`                       |
|   9 | Seeder            | CDK custom resource + Python Lambda               | Deterministic demo data                      | `scripts/seed_ddb.py` wired in `data-stack.ts` |

## 4. Data model (keys only)

**Generic (shipped):**

| Table      | PK           | SK           | GSIs                                | TTL   |
| ---------- | ------------ | ------------ | ----------------------------------- | ----- |
| `Sessions` | `session_id` | —            | `by_user` (`user_id`, `created_at`) | `ttl` |
| `Messages` | `session_id` | `created_at` | —                                   | `ttl` |

**Healthcare demo (swap via `infra/config/tables.ts`):**

| Table                   | PK           | SK            | GSIs                                          |
| ----------------------- | ------------ | ------------- | --------------------------------------------- |
| `Patients`              | `patient_id` | —             | —                                             |
| `SymptomEntries`        | `patient_id` | `recorded_at` | —                                             |
| `ActScores`             | `patient_id` | `computed_at` | —                                             |
| `EnvironmentalReadings` | `region_id`  | `recorded_at` | `by_date` (`recorded_at_bucket`, `region_id`) |
| `PatientRegion`         | `patient_id` | —             | —                                             |

Every table: `PAY_PER_REQUEST`, `PointInTimeRecovery=true`, SSE with the pattern's shared CMK. The agent task role is scoped to exactly these ARNs (plus index ARNs) — no `Resource: "*"`.

## 5. Security baseline at a glance

- **Strategic VPC endpoints** for the most sensitive traffic (Bedrock inference, Secrets Manager reads, DynamoDB, S3) — these never leave the VPC. Remaining AWS API calls (ECR, CloudWatch, Cognito) route through a single NAT Gateway on public endpoints.
- **TLS 1.2+ only** at the ALB (custom-domain mode) or CloudFront (default POC mode); HTTP:80 → 301 to HTTPS in custom-domain mode.
- **Scoped IAM task roles** — zero wildcards on DynamoDB / Bedrock / Secrets Manager (enforced by a test assertion in `agent-stack.test.ts`).
- **Container hardening** — non-root uid 10001, `readOnlyRootFilesystem: true`, all caps dropped, minimal base images (`python:3.12-slim`, `node:20-alpine`), Trivy gate in CI.
- **Data at rest** — DynamoDB SSE-KMS + PITR, Secrets Manager KMS-encrypted, CloudWatch Logs on CMK (30d default retention), ECR KMS-encrypted with scan-on-push and immutable tags.
- **Cognito** — `advancedSecurityMode=ENFORCED`, min-12-char password with all four classes, optional TOTP MFA, email-only recovery, Auth Code + PKCE only (no implicit, no client credentials).
- **HMAC + JWS** on BFF → agent with `hmac.compare_digest` + ±60s skew.
- **cdk-nag** applied to every stack; any suppression carries an inline justification and is listed in [`SECURITY.md`](./SECURITY.md).
- **Zero IAM users, zero long-lived access keys** created by the pattern; deploying principal is the customer's own (SSO / Identity Center recommended).

## 6. Where to go next

- [`DEPLOYMENT.md`](./DEPLOYMENT.md) — deploy it
- [`CUSTOMIZATION.md`](./CUSTOMIZATION.md) — retarget it
- [`SECURITY.md`](./SECURITY.md) — review it
- [`COST.md`](./COST.md) — budget it
