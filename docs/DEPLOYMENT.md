# Deployment

End-to-end guide to go from `git clone` to a working streaming agent. The happy path is five commands (see the [`README`](../README.md#getting-started)); this document fills in the detail and the troubleshooting.

## 1. Prerequisites

Install these on the machine running `cdk deploy`. Verify each before proceeding — the most common deploy failures are "version mismatch" problems discovered halfway through a synth.

| Tool        | Version              | Verify                          |
| ----------- | -------------------- | ------------------------------- |
| Node.js     | 20 LTS               | `node --version` → `v20.x`      |
| npm         | bundled with Node 20 | `npm --version`                 |
| Python      | 3.12                 | `python3.12 --version`          |
| Docker      | 24+                  | `docker --version`              |
| AWS CDK CLI | 2.150+               | `cdk --version`                 |
| AWS CLI v2  | any recent           | `aws --version` → `aws-cli/2.x` |

CDK's Docker asset pipeline runs `docker build` against `frontend/` and `backend/` at deploy time, so Docker must be running and the deploying user must be in the docker group (Linux) or have Docker Desktop running (macOS/Windows).

## 2. AWS preparation (one-time)

### 2.1 Configure an AWS profile

Two supported paths:

- **IAM Identity Center / SSO (recommended).** Run `aws configure sso`, complete the browser flow, pick your account and a permission set. CDK will pick up the resulting profile from `~/.aws/config`. Short-lived credentials, no long-lived keys.
- **Long-lived access key.** Run `aws configure` and paste an `AKIA…` + secret. Less preferred; if you take this path, narrow the deploying principal to the policy shipped at [`deployer-policy.json`](../deployer-policy.json).

Either way, the principal that runs `cdk deploy` needs the permissions in `deployer-policy.json`. See [`DEPLOYER_POLICY.md`](./DEPLOYER_POLICY.md) for the walkthrough.

```bash
# Sanity check: confirm you're pointed at the right account.
aws sts get-caller-identity
```

### 2.2 Request Bedrock model access

This is the one manual step the pattern accepts. Bedrock foundation-model access must be explicitly granted per account per region — there is no CloudFormation path for it.

1. Open the Bedrock console in your target region (`ap-southeast-1` is the default).
2. In the left nav, pick **Model access** (under "Bedrock configurations").
3. Click **Modify model access**.
4. Under **Anthropic**, tick **Claude 3.5 Sonnet** (the pattern default) — or whichever Claude model version is GA in your region. If you intend to use a cheaper model, also tick **Claude 3 Haiku**.
5. Click **Next**, then **Submit**. Approval is usually within a minute for Anthropic; longer for some providers.
6. Wait until the **Access status** column reads **Access granted**. Deploys before this step succeed but every chat turn fails with `AccessDeniedException` in the agent logs.

To pin a specific model ARN, pass `-c asp:bedrockModelArn=arn:aws:bedrock:…:foundation-model/anthropic.claude-3-5-sonnet-20240620-v1:0` on `cdk deploy`.

## 3. Clone and install

```bash
git clone https://github.com/<your-org>/streaming-agents-on-aws.git
cd streaming-agents-on-aws

# Frontend
(cd frontend && npm ci)

# Backend
(cd backend && python3.12 -m venv .venv && .venv/bin/pip install -e ".[dev]")

# Infra
(cd infra && npm ci)
```

`npm ci` and `pip install -e` both take a minute or two on a fresh clone.

## 4. Context setup

Everything pattern-specific flows through CDK context keys. **No context keys are required for a POC deploy** — the defaults stand up a working CloudFront-fronted stack. Set `asp:appDomain` when you want your own domain.

| Context key            | Required?                    | Example                   | Effect                                                                                          |
| ---------------------- | ---------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------- |
| `asp:appDomain`        | optional (enables Section 6) | `agent.example.com`       | Switches the edge from CloudFront-default to ACM + custom HTTPS listener on the ALB             |
| `asp:hostedZoneId`     | optional                     | `Z0123…`                  | If supplied with `asp:hostedZoneName`, Route 53 handles ACM validation automatically            |
| `asp:hostedZoneName`   | optional                     | `example.com`             | Paired with `asp:hostedZoneId`                                                                  |
| `asp:seedVersion`      | optional                     | `v2`                      | Bump to re-run the demo seeder on the next deploy                                               |
| `asp:bedrockModelArn`  | optional                     | (full model ARN)          | Pin to a specific Claude model version                                                          |
| `asp:kmsRemovalPolicy` | optional                     | `destroy`                 | Delete the CMK on `cdk destroy` (dev-only — data encrypted with that key becomes unrecoverable) |
| `asp:stackPrefix`      | optional                     | `AgenticStreamingPattern` | Customize the stack name prefix if you're running multiple copies in one account                |

You can set these inline on the command (`cdk deploy -c key=value`) or permanently in `infra/cdk.json` under `"context"`.

## 5. Bootstrap and deploy

```bash
cd infra

# Once per account + region combination:
cdk bootstrap aws://<account-id>/<region>

# Deploy everything — CloudFront default (no domain needed):
cdk deploy --all --require-approval never
```

The first deploy takes ~15–20 minutes. Subsequent deploys are faster (ALB and VPC are stable; the slow parts are ECS rolling updates when images change).

Stack order is handled by `bin/app.ts`: Network → Data → Ecr → Edge → Identity → Agent → Frontend → Observability. cdk-nag runs before every synth; violations fail the build before anything is provisioned.

When the deploy finishes, the stack outputs include `AgenticStreamingPattern-Edge-AppUrl`. That's your working URL — the CloudFront `https://d<hash>.cloudfront.net` domain name. Open it in a browser and skip to Section 7 (**Verify**).

## 6. Optional — upgrading to a custom domain

CloudFront is the POC default because buying a domain is a commitment the reviewer might not want to make. In production you usually do. The custom-domain path is one extra context key and a DNS record.

```bash
cdk deploy --all \
  -c asp:appDomain=agent.example.com \
  --require-approval never
```

With `asp:appDomain` set, the edge stack switches behavior:

- Provisions an ACM certificate for `asp:appDomain` (DNS-validated).
- ALB gets an HTTPS:443 listener with TLS 1.2+ and a host-header rule matching your domain.
- HTTP:80 on the ALB 301-redirects to HTTPS.
- No CloudFront distribution — browsers talk to the ALB directly.

The stack outputs include `AlbDnsName`, which looks like `AgenticStreamingPattern-Edge-PublicAlb-…elb.amazonaws.com`.

- **If you set `asp:hostedZoneId` + `asp:hostedZoneName`** — CDK creates the ACM validation CNAME in Route 53 automatically, but **not** the app-domain record itself. Add an `A` record alias or `CNAME` pointing `<asp:appDomain>` → `<AlbDnsName>`.
- **If your DNS is elsewhere** — the ACM request emits a CNAME record in the CloudFormation events; add that CNAME at your DNS provider to validate the cert, then add a separate CNAME `<asp:appDomain>` → `<AlbDnsName>` for user traffic. The deploy does not complete until ACM validation succeeds; it retries for ~30 minutes before failing.

## 7. Verify

Grab the public URL from the stack outputs:

```bash
# CloudFront default (no asp:appDomain):
aws cloudformation describe-stacks \
  --stack-name AgenticStreamingPattern-Edge \
  --query "Stacks[0].Outputs[?OutputKey=='AppUrl'].OutputValue" \
  --output text
# → https://d<hash>.cloudfront.net

# Custom domain (asp:appDomain=agent.example.com):
# → https://agent.example.com
```

Export it into `APP_URL` for the commands below.

```bash
# Health endpoint should return 200.
curl -sSf "$APP_URL/api/healthz"
# {"status":"ok","version":"..."}

# Open in a browser:
open "$APP_URL"
```

In the browser:

1. You land on `/`, which redirects to Cognito Hosted UI.
2. Sign up with an email, confirm via the verification code in your inbox.
3. Redirected back to `/chat`.
4. Ask: _"Show me Patient P-0042's ACT trend over the last 90 days."_
5. Tokens should stream in; tool-call chips appear inline; every number in the final answer traces back to a tool call in the agent CloudWatch log group `/asp/agent`.

## 8. Destroy

```bash
cd infra
cdk destroy --all
```

Caveats:

- **PITR-retained DDB tables** — the default removal policy for tables is `DESTROY`, so tables drop on destroy. For production you want `RETAIN`; flip at the DataStack prop level.
- **S3 buckets** — the ALB access-logs bucket auto-deletes objects on destroy (dev default). If you switch to `RETAIN`, you must empty it manually before CloudFormation can delete the stack.
- **KMS CMK** — by default the CMK is retained on destroy (scheduled-deletion would orphan any remaining encrypted artifacts). Pass `-c asp:kmsRemovalPolicy=destroy` to schedule it for deletion if you know you're tearing the whole account down.
- **Cognito user pool** — pool and all users are deleted along with the IdentityStack. If you want to keep user records, migrate them out before `cdk destroy`.

## 9. Troubleshooting

### `AccessDeniedException` in agent logs on every chat turn

Bedrock model access is not granted for the region. Re-check Section 2.2. Access is per-region: enabling it in `us-east-1` does not help an `ap-southeast-1` deploy.

### ACM cert validation is stuck (custom-domain mode only)

This only applies when you passed `-c asp:appDomain=…`. The CloudFront default path does not request an ACM cert.

CloudFormation will show the cert request in `PENDING_VALIDATION` for up to 30 minutes.

- If you did **not** set `asp:hostedZoneId`, open the ACM console → click the pending cert → grab the validation CNAME → add it at your DNS provider. Within a few minutes CloudFormation advances.
- If you **did** set `asp:hostedZoneId` but validation is still stuck, confirm the hosted zone actually answers for the base of `asp:appDomain`. Route 53 creates the validation record, but if the zone isn't authoritative for that name the record doesn't help.

### Cognito domain prefix collision

Cognito Hosted UI needs a globally-unique domain prefix. If the default conflicts with another pool in any AWS account, the deploy fails with `Domain already exists`. Override with `-c asp:cognitoDomainPrefix=<your-unique-prefix>`.

### ECS tasks cycle — "stopped reason: ResourceInitializationError"

Open the ECS console → the agent or frontend service → **Events** tab, then read the stopped-task reason.

- **`CannotPullContainerError: pull access denied`** — the image has not been pushed to ECR yet, or the task execution role cannot reach ECR. ECR image pulls go through the NAT Gateway to public AWS endpoints; verify the NAT Gateway is healthy and the private subnet route table has a `0.0.0.0/0` route to the NAT.
- **`Essential container in task exited`** — the container crashed on start. Logs are in `/asp/agent` or `/asp/frontend`. Most common cause is a missing environment variable; check the task definition.

### Health checks failing

The agent health check hits `http://127.0.0.1:8080/healthz`; the frontend hits `http://127.0.0.1:8080/api/healthz`. If tasks cycle on health-check failures:

1. Confirm the container actually started (see above).
2. Confirm the security groups allow the ALB and ECS agent to reach the container port (sg-alb → sg-frontend:8080; sg-frontend → sg-agent:8080 via Cloud Map DNS).
3. Check for cold-start timeouts — the default start period is 30 s; Python services sometimes need more if Strands' model catalog is slow. Increase via the task-definition `healthCheck.startPeriod`.

### `cdk bootstrap` fails with insufficient permissions

The deploying principal is missing a permission used during bootstrap (`iam:CreateRole` on `cdk-*-cfn-exec-role`, `s3:CreateBucket` on the asset bucket, `ssm:PutParameter` on `/cdk-bootstrap/*`). Check [`deployer-policy.json`](../deployer-policy.json) against the current bootstrap requirements and widen the deployer policy if AWS has added a new one. The policy walkthrough is in [`DEPLOYER_POLICY.md`](./DEPLOYER_POLICY.md).

### Tokens never start streaming, but no error shows

Likely causes in order of probability:

1. **BFF is silently 502'ing** — check `/asp/frontend` logs for a Cloud Map DNS failure (`agent.asp.internal` not resolving).
2. **Agent is authenticating but not streaming** — check `/asp/agent` logs for `auth.denied` events (HMAC or JWS mismatch). The BFF and agent must share the same `service-token-hmac` secret; if you manually rotated only one side they will disagree.
3. **Bedrock is throttling** — check the observability dashboard's Bedrock throttle panel. The model has account-level TPS limits that a burst of users can hit.
