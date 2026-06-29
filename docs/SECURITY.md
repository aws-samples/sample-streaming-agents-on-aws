# Security

The pattern's security posture is a first-class concern, not a review-time add-on. Every item below is enforced by code or CI; suppressions are explicit and justified.

## 1. Security posture checklist

One-to-one map to the acceptance criteria in `requirements.md` §6. The "enforced in code by" column points at the concrete line you can audit.

|    # | Requirement                                                   | How it's enforced                                                                                                                                                                                          |
| ---: | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|  6.1 | cdk-nag runs on every stack; suppressions are justified       | `infra/bin/app.ts` applies `AwsSolutionsChecks({ verbose: true })`; suppressions in each stack carry `reason` strings and are enumerated in §2 below                                                       |
|  6.2 | Every S3 bucket: block-public-access + SSE + TLS-only         | `EdgeStack.AlbAccessLogsBucket` uses `BlockPublicAccess.BLOCK_ALL`, `encryption: S3_MANAGED`, `enforceSSL: true`                                                                                           |
|  6.3 | Every DynamoDB table: PITR + SSE                              | `DataStack._buildDomainTable` and the Sessions/Messages builders share a `baseTableProps` with `pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true }` and `encryption: CUSTOMER_MANAGED` |
|  6.4 | CloudWatch log groups: KMS + ≤30d retention                   | `AgentStack.AgentLogGroup`, `FrontendStack.frontendLogGroup`, `DataStack.SeederLogGroup`, `ObservabilityStack` — all use the shared CMK and `RetentionDays.ONE_MONTH`                                      |
|  6.5 | ECR: scan-on-push + immutable tags + KMS                      | `EcrStack` — two repos with `imageScanOnPush: true`, `imageTagMutability: IMMUTABLE`, `encryption: KMS`                                                                                                    |
|  6.6 | Task roles scoped — zero wildcards on DDB / Bedrock / Secrets | `AgentStack.taskRole` and `FrontendStack` task role use literal ARNs; enforced by assertions in `infra/test/agent-stack.test.ts` and `infra/test/frontend-stack.test.ts`                                   |
|  6.7 | No `0.0.0.0/0` ingress except ALB 443                         | `NetworkStack._addAppSecurityGroups` — sg-frontend and sg-agent reference other SGs by id; asserted in `infra/test/network-stack.sg.test.ts`                                                               |
|  6.8 | ALB TLS 1.2+ with HTTPS-only listener + HTTP→HTTPS redirect   | `EdgeStack.HttpsListener` uses `SslPolicy.RECOMMENDED_TLS`; `EdgeStack.HttpListener` issues `ListenerAction.redirect({ protocol: 'HTTPS', permanent: true })`                                              |
|  6.9 | Strategic VPC endpoints + 1 NAT Gateway                       | `NetworkStack` — 2 gateway endpoints (DynamoDB, S3) + 2 interface endpoints (Bedrock Runtime, Secrets Manager); private subnets are `PRIVATE_WITH_EGRESS` with 1 NAT GW for remaining AWS API traffic      |
| 6.10 | Container hardening: non-root, read-only rootfs, caps dropped | `AgentStack.AgentTaskDef.agent` + `FrontendStack` both set `user: '10001:10001'`, `readonlyRootFilesystem: true`, `linuxParameters.dropCapabilities(Capability.ALL)`                                       |
| 6.11 | Trivy gate, zero CRITICAL/HIGH                                | `.github/workflows/ci.yml` trivy job fails the build on CRITICAL or HIGH findings                                                                                                                          |
| 6.12 | Secrets live in Secrets Manager only                          | `IdentityStack.serviceTokenSecret` + `cognitoClientSecret` are KMS-encrypted; secret _values_ never flow through task-definition env vars, only secret ARNs (see the ECS2 note in §2)                      |
| 6.13 | Zero IAM users; zero long-lived keys                          | Pattern creates no `iam.User`; deploying principal is the customer's own SSO/Identity Center session                                                                                                       |
| 6.14 | Deployer policy is scoped, not `*:*`                          | `deployer-policy.json` at the repo root uses name-prefix and tag conditions; walkthrough in [`DEPLOYER_POLICY.md`](./DEPLOYER_POLICY.md)                                                                   |

## 2. cdk-nag suppressions (cumulative)

Every cdk-nag suppression anywhere in the CDK code MUST appear here with justification. If it's not listed, it's not allowed.

| Stack               | Resource                                | Rule                        | Reason                                                                                                                                                                                                                                                                                                                                           |
| ------------------- | --------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| NetworkStack        | Flow-log IAM role                       | AwsSolutions-IAM5           | CDK-generated flow-logs role uses a wildcard log-stream ARN within its own log group. The resource is scoped by path prefix and the role has no other statements.                                                                                                                                                                                |
| NetworkStack        | sg-alb                                  | AwsSolutions-EC23           | sg-alb is the public ALB entry point. 0.0.0.0/0 ingress on 443 is by design; no other SG in this stack accepts 0.0.0.0/0. Enforced by a `network-stack.sg.test.ts` assertion.                                                                                                                                                                    |
| DataStack           | SeederLambda/ServiceRole                | AwsSolutions-IAM4           | CDK `lambda.Function` attaches AWSLambdaBasicExecutionRole by default for CloudWatch Logs writes. The role has no other managed policies; log group is provisioned explicitly.                                                                                                                                                                   |
| DataStack           | SeederLambda/ServiceRole                | AwsSolutions-IAM5           | Default log-stream wildcard on the seeder lambda's own log group. Same pattern as the flow-log role; no permission drift.                                                                                                                                                                                                                        |
| DataStack           | SeederProvider (framework lambdas)      | AwsSolutions-IAM4           | CDK custom-resource provider framework attaches AWSLambdaBasicExecutionRole to its internal helper lambda. Not customer-facing; no app credentials flow through it.                                                                                                                                                                              |
| DataStack           | SeederProvider (framework lambdas)      | AwsSolutions-IAM5           | CDK provider grants `lambda:InvokeFunction` with a version-suffix wildcard on the user lambda ARN. Root ARN is already scoped.                                                                                                                                                                                                                   |
| DataStack           | SeederProvider (framework lambdas)      | AwsSolutions-L1             | CDK-managed provider lambda runtime is controlled by the aws-cdk-lib version, not this pattern; upgrade handled by a version bump.                                                                                                                                                                                                               |
| IdentityStack       | UserPool                                | AwsSolutions-COG2           | MFA is OPTIONAL by design (Design §5.6). Customers flip to REQUIRED via the console or a prop; threat protection is FULL_FUNCTION, which provides adaptive-MFA coverage.                                                                                                                                                                         |
| IdentityStack       | UserPool                                | AwsSolutions-COG8           | Cognito Plus tier is a paid add-on. The pattern ships on the default tier with FULL_FUNCTION threat protection; customers opt into Plus tier if required.                                                                                                                                                                                        |
| IdentityStack       | ServiceTokenSecret                      | AwsSolutions-SMG4           | Service-token HMAC rotation is manual in v1. Secret is machine-generated and tagged rotate=manual.                                                                                                                                                                                                                                               |
| IdentityStack       | CognitoClientSecret                     | AwsSolutions-SMG4           | Cognito app-client secret is regenerated by recreating the app client, not via Secrets Manager rotation.                                                                                                                                                                                                                                         |
| IdentityStack       | Custom::UserPoolClientSecret helper     | AwsSolutions-IAM4, IAM5, L1 | CDK auto-generated helper used to read the Cognito app-client secret. Framework-internal; runtime/policies controlled by aws-cdk-lib, not this pattern.                                                                                                                                                                                          |
| EdgeStack           | AlbAccessLogsBucket                     | AwsSolutions-S1             | This bucket is itself the ALB access-logs sink. Logging its own access would require a second logs bucket; customers who need that can layer it on. Block-public-access + SSE + SecureTransport deny are enforced.                                                                                                                               |
| EdgeStack (CF mode) | Distribution                            | AwsSolutions-CFR1           | No geo restrictions on the POC default. Customers with regional constraints configure `asp:appDomain` and front their custom-domain ALB with a WAF.                                                                                                                                                                                              |
| EdgeStack (CF mode) | Distribution                            | AwsSolutions-CFR2           | WAF is not wired in v1 for the POC default. Adding a WebACL is a straightforward extension once the customer moves past POC; documented in [`CUSTOMIZATION.md`](./CUSTOMIZATION.md) and this doc.                                                                                                                                                |
| EdgeStack (CF mode) | Distribution                            | AwsSolutions-CFR3           | CloudFront access logging is not enabled by default to keep POC costs low and the deploy fast. ALB access logs capture origin-side requests for debugging; enabling CF access logs is a single prop flip for customers who need edge-layer logs.                                                                                                 |
| EdgeStack (CF mode) | Distribution                            | AwsSolutions-CFR4           | POC default uses the CloudFront default certificate (`*.cloudfront.net`) with TLS 1.2+ minimum. Production upgrade path: set `asp:appDomain` to switch to an ACM cert on the ALB and remove CloudFront.                                                                                                                                          |
| EdgeStack (CF mode) | Distribution                            | AwsSolutions-CFR5           | Origin protocol is HTTP on port 80 (CloudFront → ALB) inside this account. The ALB is internet-facing only because CloudFront requires a publicly resolvable origin; viewer protocol is HTTPS-only and production customers upgrade to `asp:appDomain`.                                                                                          |
| EdgeStack (CF mode) | Distribution                            | AwsSolutions-CFR7           | Origin Access Control (OAC) is S3-only. The ALB origin authenticates via a CloudFront custom header in more hardened setups; POC default keeps the wiring simple.                                                                                                                                                                                |
| AgentStack          | Task execution role + CDK asset helpers | AwsSolutions-IAM4, IAM5, L1 | Stack-level suppression on framework-internal resources only (ECS task execution role attaches the AWS-managed `AmazonECSTaskExecutionRolePolicy`; CDK Docker-asset pipeline has log-stream wildcards). The **agent task role** is scoped to exact ARNs — zero wildcards on DDB/Bedrock/Secrets Manager, enforced by `test/agent-stack.test.ts`. |
| AgentStack          | Agent task definition env vars          | AwsSolutions-ECS2           | Non-sensitive config only (table names, model ARN, secret-manager ARNs — not secret values). Real secret values are retrieved at runtime via the Secrets Manager API using the task role's scoped read permission.                                                                                                                               |
| FrontendStack       | Task execution role + CDK asset helpers | AwsSolutions-IAM4, IAM5, L1 | Same framework-internal suppression as AgentStack. The **frontend task role** is scoped to exactly two Secrets Manager ARNs + the specific Cognito User Pool ARN — enforced by `test/frontend-stack.test.ts`.                                                                                                                                    |
| FrontendStack       | Frontend task definition env vars       | AwsSolutions-ECS2           | Non-sensitive config only (Cognito pool/client/domain/region, APP_BASE_URL, AGENT_INTERNAL_URL, APP_VERSION, NODE_ENV). Cognito client secret, session signing secret, and service-token HMAC flow through `ecs.Secret.fromSecretsManager` and are never stored as task-definition env.                                                          |
| ObservabilityStack  | Dashboard                               | AwsSolutions-CW5            | CloudWatch dashboards have no IAM-bounded resource policy. Viewer access is controlled by the caller's `cloudwatch:GetDashboard` permission, not by a dashboard-attached policy.                                                                                                                                                                 |

Every suppression is applied with an inline `reason` string in the CDK code. Dropping one means deleting both the justification here and the `NagSuppressions.addResourceSuppressions` call.

## 3. Secret rotation runbook

v1 rotates secrets manually. There are two secrets the pattern creates.

### 3.1 Rotate the HMAC secret (`agentic-streaming-pattern/service-token-hmac`)

The BFF and the agent both read this secret to sign / verify the `X-Service-Token` header **and** the `X-Principal` JWS. Rotation must be atomic from the tasks' view.

```bash
# 1. Generate a new value via Secrets Manager — do NOT do this by hand.
aws secretsmanager put-secret-value \
  --secret-id agentic-streaming-pattern/service-token-hmac \
  --generate-secret-string '{"PasswordLength":48,"ExcludePunctuation":true}'

# 2. Force a fresh deploy so both services pick up the new version.
cd infra && cdk deploy --all
```

The agent and BFF both cache the secret for 5 minutes (`backend/app/secrets.py` TTL cache; similar on the BFF side). During the overlap window, in-flight requests may fail `auth.denied` until the older service refreshes — expect a brief spike on the `auth.denied` alarm and let it subside.

### 3.2 Rotate the Cognito app-client secret

Cognito does not expose a rotate-in-place API for app-client secrets. Rotation means recreating the app client:

```bash
cd infra
cdk deploy AgenticStreamingPattern-Identity --force  # recreates the client if its logical id changes
```

The pattern mirrors the generated client secret into Secrets Manager (`agentic-streaming-pattern/cognito-client-secret`) so the BFF reads a stable ARN. A redeploy that rotates the Cognito client also rotates the secret; sign-ins in flight fail and users re-auth.

## 4. Cognito federation — swapping to an external IdP

Cognito ships in v1 as the auth provider so the demo is reviewable end-to-end. The verification pattern the BFF uses (OIDC code + PKCE exchange, JWT signature verification against a JWKS, short-lived httpOnly session cookie) is generic — swapping to a different IdP is a Cognito **federation** exercise, not a BFF rewrite.

Wire any of the below as an external identity provider on the User Pool. Users sign in through the external IdP; Cognito issues the pattern's tokens, and the BFF continues to verify them as today.

### Azure AD (Entra ID)

- **Issuer URL**: `https://login.microsoftonline.com/<tenant-id>/v2.0`
- **JWKS endpoint**: `https://login.microsoftonline.com/<tenant-id>/discovery/v2.0/keys`
- **App registration redirect URI**: `https://<cognito-domain>/oauth2/idpresponse`
- In Cognito: _User pool → Sign-in experience → Federated identity provider sign-in_ → add an OIDC provider with the above.

### Okta

- **Issuer URL**: `https://<your-org>.okta.com` (or `https://<your-org>.okta.com/oauth2/default` for the default auth server)
- **JWKS endpoint**: `https://<your-org>.okta.com/oauth2/default/v1/keys`
- **Okta app redirect URI**: `https://<cognito-domain>/oauth2/idpresponse`
- Same federation setup; Okta exposes a single client id/secret per application.

### AWS IAM Identity Center (SSO)

- **Issuer URL**: visible on the IAM Identity Center settings page as the "Instance URL"; format `https://portal.sso.<region>.amazonaws.com/saml/metadata/<instance-id>` (SAML) or the OIDC equivalent if you've enabled OIDC federation.
- **JWKS endpoint**: published under the Identity Center instance's OIDC discovery document.
- **Redirect URI**: `https://<cognito-domain>/oauth2/idpresponse`
- Identity Center is SAML-first; if your organization is SAML-only, enable SAML federation on the User Pool rather than OIDC.

For all three, the BFF's session-cookie flow stays unchanged. You can leave Cognito's local user-sign-up on for fallback or disable it once federation is in place.

## 5. Threat model summary

A short STRIDE pass. Scope is the runtime plane — deploy-time threats live in [`DEPLOYER_POLICY.md`](./DEPLOYER_POLICY.md).

**In scope:** browser ↔ BFF ↔ agent ↔ Bedrock / DynamoDB, at runtime, inside one AWS account.
**Out of scope:** multi-tenant isolation beyond Cognito users, detailed PII handling, regulatory compliance attestations, content moderation for generated text.

| STRIDE                     | What we worry about                                        | How the pattern addresses it                                                                                                                                                                                                                                      |
| -------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S**poofing               | Attacker forges a request into the agent bypassing the BFF | Agent is in a private subnet, reachable only from sg-frontend; BFF → agent carries HMAC + signed JWS; agent verifies both with constant-time comparison and ±60s replay window                                                                                    |
| **T**ampering              | Attacker mutates in-flight tokens or session state         | TLS 1.2+ end-to-end; SSE stream is one-way and not replayable server-side (each stream is a fresh Bedrock invocation); `Messages.PutItem` is idempotent on `message_id` so replayed writes are no-ops                                                             |
| **R**epudiation            | "I didn't ask that" / "the agent didn't say that"          | Every user + assistant message persisted with `created_at` + `message_id` + `tokens_in/out`; `req_id` propagates through BFF and agent logs so a single conversation is traceable in CloudWatch                                                                   |
| **I**nformation disclosure | Cross-session leakage; secret leakage; log leakage         | `Sessions.user_id` check before streaming rejects cross-user access with 403; secrets live only in Secrets Manager (never task env or logs); auth failure metrics carry a cardinality-capped `reason` dimension (no header/token content)                         |
| **D**enial of service      | Burst of users, runaway tool loops, oversize messages      | `max_tool_calls_per_turn = 12` cap on the agent; `user_message` size capped at 16 KB; DDB on-demand absorbs bursts; CloudWatch alarms on Bedrock + DDB throttles + 5xx rate + p95 first-token latency                                                             |
| **E**levation of privilege | Compromised container escapes into AWS with wide IAM       | Task roles scoped to exact ARNs (zero wildcards on DDB / Bedrock / Secrets Manager); containers run non-root with read-only root fs and all caps dropped; assertions in `agent-stack.test.ts` and `frontend-stack.test.ts` fail the build if the IAM grants drift |

Known acknowledged tradeoffs:

- The BFF and agent share a **single HMAC secret** for both the service-token and the principal JWS. That's a deliberate v1 simplification; rotating both with one secret is simpler than two. A customer who wants separation can split the secret at deploy time without a code change (set two distinct `*_SECRET_ID` env vars).
- **Bedrock model access** is a manual console step. No CloudFormation path exists for it, and we don't automate it.
- **No RAG in v1.** The agent cannot retrieve unstructured knowledge today. The add-on path is Bedrock Knowledge Bases; see [`CUSTOMIZATION.md`](./CUSTOMIZATION.md) §6.
