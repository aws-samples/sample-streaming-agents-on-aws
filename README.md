# Streaming Agents on AWS

A reference architecture for deploying real-time AI agents on AWS with Server-Sent Events (SSE) streaming. This pattern combines a Next.js BFF (Backend-for-Frontend), a FastAPI agent service powered by Amazon Bedrock (Claude), and a fully automated CDK infrastructure pipeline.

![Architecture Diagram](docs/diagrams/design/architecture.jpg)

---

## Table of Contents

- [Overview](#overview)
- [Architecture](#architecture)
- [Prerequisites](#prerequisites)
- [Getting Started](#getting-started)
  - [1. Clone the Repository](#1-clone-the-repository)
  - [2. Install Dependencies](#2-install-dependencies)
  - [3. Configure AWS Credentials](#3-configure-aws-credentials)
  - [4. Request Bedrock Model Access](#4-request-bedrock-model-access)
  - [5. Bootstrap CDK](#5-bootstrap-cdk)
  - [6. Deploy](#6-deploy)
- [Verify the Deployment](#verify-the-deployment)
- [Project Structure](#project-structure)
- [Configuration](#configuration)
- [Local Development](#local-development)
- [Testing](#testing)
- [Custom Domain Setup](#custom-domain-setup)
- [Tear Down](#tear-down)
- [Troubleshooting](#troubleshooting)
- [Documentation](#documentation)
- [Security](#security)

---

## Overview

This pattern demonstrates:

- **Real-time AI streaming** — SSE-based token streaming from Amazon Bedrock (Claude) to the browser with sub-second first-token latency
- **Agentic tool use** — The AI agent calls domain-specific tools (query patient data, compute analytics) and streams results inline
- **Production security** — Cognito OIDC auth, HMAC-signed service tokens, KMS encryption at rest, zero IAM wildcards on data-plane
- **Full observability** — CloudWatch dashboard, alarms, EMF metrics, structured logging
- **One-command deploy** — `cdk deploy --all` provisions everything from VPC to working URL

---

## Architecture

The system uses a layered architecture deployed entirely on AWS:

| Layer             | Components                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------ |
| **Edge**          | CloudFront (TLS 1.2+) → ALB                                                                |
| **Compute**       | ECS Fargate — Frontend (Next.js BFF, 512 CPU) + Agent (FastAPI, 1024 CPU)                  |
| **Data**          | DynamoDB (7 tables: Sessions, Messages, 5 domain tables) — CMK-SSE, PITR                   |
| **AI**            | Amazon Bedrock — Claude Sonnet via VPC Endpoint (streaming inference)                      |
| **Identity**      | Cognito User Pool (OIDC Auth Code + PKCE), Secrets Manager                                 |
| **Network**       | VPC (2 AZs, private subnets + NAT), VPC Endpoints (DynamoDB, S3, Bedrock, Secrets Manager) |
| **Observability** | CloudWatch Dashboard + Alarms, SNS, Container Insights v2                                  |

**Request flow:** Browser → CloudFront (HTTPS:443) → ALB (HTTP:8080) → Frontend BFF (:8080) → Agent service (Cloud Map DNS `agent.asp.internal:8080`, HMAC-signed) → Bedrock (streaming via VPC Endpoint)

---

## Prerequisites

Ensure these are installed before proceeding:

| Tool        | Version              | Verify                          |
| ----------- | -------------------- | ------------------------------- |
| Node.js     | 20 LTS               | `node --version` → `v20.x`      |
| npm         | bundled with Node 20 | `npm --version`                 |
| Python      | 3.12                 | `python3.12 --version`          |
| Docker      | 24+ (running)        | `docker --version`              |
| AWS CDK CLI | 2.150+               | `cdk --version`                 |
| AWS CLI v2  | any recent           | `aws --version` → `aws-cli/2.x` |

> **Note:** Docker must be running during deployment. CDK builds container images for both frontend and backend at deploy time.

---

## Getting Started

### 1. Clone the Repository

```bash
git clone https://github.com/aws-samples/sample-streaming-agents-on-aws.git
cd sample-streaming-agents-on-aws
```

### 2. Install Dependencies

```bash
# Frontend (Next.js)
cd frontend
npm ci
cd ..

# Backend (Python/FastAPI)
cd backend
python3.12 -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"
cd ..

# Infrastructure (CDK)
cd infra
npm ci
cd ..
```

### 3. Configure AWS Credentials

**Option A — IAM Identity Center / SSO (recommended):**

```bash
aws configure sso
# Complete the browser flow, pick your account and permission set
```

**Option B — Access keys (short-lived preferred):**

```bash
aws configure
# Enter your access key ID and secret access key
```

Verify you're pointing at the correct account:

```bash
aws sts get-caller-identity
```

The deploying principal needs the permissions in [`deployer-policy.json`](./deployer-policy.json). See [`docs/DEPLOYER_POLICY.md`](./docs/DEPLOYER_POLICY.md) for details.

### 4. Request Bedrock Model Access

This is a one-time manual step per account per region:

1. Open the [Bedrock console](https://console.aws.amazon.com/bedrock) in your target region (default: `ap-southeast-1`)
2. Navigate to **Model access** (left nav, under "Bedrock configurations")
3. Click **Modify model access**
4. Under **Anthropic**, tick **Claude Sonnet** (or your preferred Claude model)
5. Click **Next** → **Submit**
6. Wait until **Access status** shows **Access granted** (usually ~1 minute)

> Without this step, the deploy succeeds but every chat turn returns `AccessDeniedException`.

### 5. Bootstrap CDK

Run this once per AWS account + region combination:

```bash
cd infra
cdk bootstrap aws://<ACCOUNT_ID>/<REGION>
```

Example:

```bash
cdk bootstrap aws://123456789012/ap-southeast-1
```

### 6. Deploy

```bash
cd infra
cdk deploy --all --require-approval never
```

The first deploy takes ~15–20 minutes. When complete, the stack outputs include your application URL:

```
AgenticStreamingPattern-Edge.AppUrl = https://d1234abcdef.cloudfront.net
```

---

## Verify the Deployment

```bash
# Get the app URL from stack outputs
APP_URL=$(aws cloudformation describe-stacks \
  --stack-name AgenticStreamingPattern-Edge \
  --query "Stacks[0].Outputs[?OutputKey=='AppUrl'].OutputValue" \
  --output text)

echo $APP_URL

# Health check
curl -sSf "$APP_URL/api/healthz"
# → {"status":"ok","version":"..."}

# Open in browser
open "$APP_URL"
```

In the browser:

1. You'll be redirected to the Cognito Hosted UI
2. Sign up with an email and confirm via verification code
3. Start chatting with the AI agent

---

## Project Structure

```
sample-streaming-agents-on-aws/
├── backend/                 # Agent service (FastAPI + Bedrock)
│   ├── app/                 # Application code
│   │   ├── main.py          # FastAPI entry point
│   │   ├── agent.py         # Strands agent orchestration
│   │   ├── streaming.py     # SSE streaming logic
│   │   ├── auth.py          # HMAC + JWS verification
│   │   ├── db.py            # DynamoDB operations
│   │   └── metrics.py       # EMF metric emission
│   ├── config/              # Agent tools + prompts
│   ├── tests/               # Unit + property tests
│   ├── Dockerfile           # Production container image
│   └── pyproject.toml       # Python dependencies
├── frontend/                # Next.js BFF + Chat UI
│   ├── src/
│   │   ├── app/             # Next.js App Router pages + API routes
│   │   ├── components/      # React chat components
│   │   └── lib/             # OIDC, HMAC, SSE parser, agent client
│   ├── Dockerfile           # Production container image
│   └── package.json         # Node dependencies
├── infra/                   # AWS CDK infrastructure
│   ├── bin/app.ts           # CDK app entry point (stack graph)
│   ├── lib/                 # CDK stack definitions
│   │   ├── network-stack.ts # VPC, subnets, SGs, VPC endpoints
│   │   ├── data-stack.ts    # DynamoDB tables + seeder
│   │   ├── ecr-stack.ts     # ECR repositories
│   │   ├── edge-stack.ts    # CloudFront + ALB
│   │   ├── identity-stack.ts# Cognito + Secrets Manager
│   │   ├── agent-stack.ts   # Agent ECS Fargate service
│   │   ├── frontend-stack.ts# Frontend ECS Fargate service
│   │   └── observability-stack.ts # Dashboard + alarms
│   ├── config/tables.ts     # Domain table definitions
│   ├── test/                # CDK infrastructure tests
│   └── package.json         # CDK dependencies
├── shared/                  # Shared types (Python + TypeScript)
│   ├── openapi.yaml         # OpenAPI spec
│   └── types/               # SSE event types
├── scripts/                 # Utility scripts (seeder, testing)
├── docs/                    # Documentation
│   ├── ARCHITECTURE.md
│   ├── DEPLOYMENT.md
│   ├── SECURITY.md
│   ├── CUSTOMIZATION.md
│   ├── COST.md
│   └── diagrams/
└── .github/workflows/       # CI/CD (lint, test, audit)
```

---

## Configuration

All pattern-specific settings flow through CDK context keys. **No context keys are required for a default POC deploy.**

| Context Key               | Required | Default                   | Description                                               |
| ------------------------- | -------- | ------------------------- | --------------------------------------------------------- |
| `asp:appDomain`           | No       | _(CloudFront)_            | Set to use a custom domain with ACM cert                  |
| `asp:hostedZoneId`        | No       | —                         | Route 53 hosted zone for ACM auto-validation              |
| `asp:hostedZoneName`      | No       | —                         | Paired with `asp:hostedZoneId`                            |
| `asp:bedrockModelArn`     | No       | Claude Sonnet             | Pin to a specific Bedrock model ARN                       |
| `asp:seedVersion`         | No       | `v1`                      | Bump to re-run the demo data seeder                       |
| `asp:cognitoDomainPrefix` | No       | `asp-pattern-dev`         | Cognito Hosted UI domain prefix (must be globally unique) |
| `asp:kmsRemovalPolicy`    | No       | `retain`                  | Set to `destroy` for dev sandboxes                        |
| `asp:stackPrefix`         | No       | `AgenticStreamingPattern` | Custom stack name prefix                                  |

Set inline or in `infra/cdk.json`:

```bash
cdk deploy --all -c asp:bedrockModelArn=arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-3-5-sonnet-20240620-v1:0
```

---

## Local Development

### Backend

```bash
cd backend
source .venv/bin/activate

# Run locally (requires AWS credentials for Bedrock/DynamoDB)
uvicorn app.main:app --host 0.0.0.0 --port 8080 --reload

# Lint
ruff check .

# Type check
mypy app/
```

### Frontend

```bash
cd frontend
npm run dev
# → http://localhost:3000
```

### Infrastructure

```bash
cd infra

# Synthesize (validates all stacks + cdk-nag)
cdk synth

# Diff against deployed
cdk diff
```

---

## Testing

### Backend Tests

```bash
cd backend
source .venv/bin/activate
pytest                    # Unit tests
pytest -m slow            # Property-based tests
```

### Frontend Tests

```bash
cd frontend
npx vitest --run
```

### Infrastructure Tests

```bash
cd infra
npx vitest --run
```

---

## Custom Domain Setup

To switch from the default CloudFront URL to your own domain:

```bash
cd infra
cdk deploy --all \
  -c asp:appDomain=chat.example.com \
  -c asp:hostedZoneId=Z0123456789ABC \
  -c asp:hostedZoneName=example.com \
  --require-approval never
```

This provisions an ACM certificate, configures HTTPS:443 on the ALB, and adds an HTTP→HTTPS redirect. You'll need to add a DNS CNAME/alias record pointing your domain to the ALB DNS name (printed in stack outputs).

---

## Tear Down

```bash
cd infra
cdk destroy --all
```

> **Note:** Default removal policy is `DESTROY` for dev sandboxes. DynamoDB tables, S3 buckets, and the Cognito user pool are all deleted. For production, override removal policies to `RETAIN`.

---

## Troubleshooting

| Problem                                           | Solution                                                                                 |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `AccessDeniedException` on chat                   | Bedrock model access not granted — see [step 4](#4-request-bedrock-model-access)         |
| ACM cert stuck in `PENDING_VALIDATION`            | Add the CNAME from ACM console to your DNS provider                                      |
| Cognito domain prefix collision                   | Use `-c asp:cognitoDomainPrefix=<unique-prefix>`                                         |
| ECS tasks cycling (`ResourceInitializationError`) | Check stopped-task reason in ECS console; usually an image pull or env var issue         |
| Health checks failing                             | Verify security groups allow ALB → frontend :8080 and frontend → agent :8080             |
| Tokens never stream (no error)                    | Check `/asp/frontend` logs for DNS resolution failures or `/asp/agent` for `auth.denied` |

For detailed troubleshooting, see [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md#9-troubleshooting).

---

## Documentation

| Document                                        | Description                                 |
| ----------------------------------------------- | ------------------------------------------- |
| [ARCHITECTURE.md](./docs/ARCHITECTURE.md)       | Detailed architecture decisions             |
| [DEPLOYMENT.md](./docs/DEPLOYMENT.md)           | Full deployment walkthrough                 |
| [SECURITY.md](./docs/SECURITY.md)               | Security controls and posture               |
| [CUSTOMIZATION.md](./docs/CUSTOMIZATION.md)     | How to retarget the pattern for your domain |
| [COST.md](./docs/COST.md)                       | Cost breakdown and optimization             |
| [DEPLOYER_POLICY.md](./docs/DEPLOYER_POLICY.md) | IAM policy for the deploying principal      |

---

## Security

- **Authentication:** Cognito User Pool with OIDC Authorization Code + PKCE flow
- **Service-to-service auth:** HMAC-signed `X-Service-Token` + JWS-signed `X-Principal` headers
- **Encryption at rest:** KMS CMK across DynamoDB, Secrets Manager, CloudWatch Logs, ECR
- **Encryption in transit:** TLS 1.2+ at CloudFront/ALB; HTTPS-only viewer policy
- **Network isolation:** Private subnets, VPC endpoints for sensitive services (Bedrock, Secrets Manager)
- **Container hardening:** Non-root UID 10001, read-only root filesystem, all capabilities dropped
- **IAM least privilege:** Zero `Resource: "*"` wildcards on DynamoDB, Bedrock, and Secrets Manager actions
- **Compliance:** cdk-nag AwsSolutions rule pack enforced on every `cdk synth`

See [`docs/SECURITY.md`](./docs/SECURITY.md) for the full security posture.

See [CONTRIBUTING](CONTRIBUTING.md#security-issue-notifications) for more information.

## License

This library is licensed under the MIT-0 License. See the [LICENSE](LICENSE) file.
