# Deployer Policy

Walkthrough of [`deployer-policy.json`](../deployer-policy.json). The policy is scoped — not `*:*` — so a customer can hand it to an admin and get a reviewable grant of the minimum permissions needed for `cdk bootstrap` + `cdk deploy --all` of this pattern.

## Intended use

Attach this policy to the IAM principal that runs `cdk deploy`. In an IAM Identity Center (SSO) flow, that means attaching it to the permission set your deploying user assumes. With long-lived keys, attach directly to the IAM user — but prefer SSO where possible.

The policy covers bootstrap + deploy + destroy. It does not cover runtime actions (those are handled by the scoped task roles `AgenticStreamingPattern-Agent` and `AgenticStreamingPattern-Frontend` create for the running services).

## Scoping strategy

Three narrowing techniques, applied wherever the AWS service supports them:

1. **Name-prefix ARN conditions.** Resources named `AgenticStreamingPattern-*` or `agentic-streaming-pattern/*` are the only targets. Example: CloudFormation, DynamoDB, ECR, SNS, Secrets Manager, IAM roles, Lambda functions.
2. **ARN-structure scoping.** For services whose ARNs embed the region/account pattern, we scope by the service-specific path rather than a name condition. Example: `arn:aws:dynamodb:*:*:table/AgenticStreamingPattern-*/index/*`.
3. **Condition keys.** Where neither ARN scoping nor name prefix applies, we use service-specific condition keys — `ecs:cluster`, `secretsmanager:Name`, `iam:AWSServiceName` — to narrow to the pattern's resources.

A small number of statements remain resource-`*` because the services they cover don't provide resource-level scoping (VPC / EC2 resources, CloudWatch Logs / Metrics / Dashboards, ELBv2, ACM, Cognito, KMS key-creation). Where this happens, the service is audited separately and the risk called out below.

## Statement-by-statement

### `CallerIdentity`

```json
sts:GetCallerIdentity on *
```

CDK calls `GetCallerIdentity` at the start of every synth to resolve `Aws.ACCOUNT_ID` and `Aws.REGION`. The call returns identity metadata for the caller itself and carries no scoped resource.

### `CdkBootstrapSsmRead`

```json
ssm:GetParameter* on /cdk-bootstrap/* and /aws/service/*
```

`cdk bootstrap` writes the bootstrap version into `/cdk-bootstrap/hnb659fds/version`; every subsequent `cdk deploy` reads it to refuse deploys against a stale bootstrap. `/aws/service/*` covers the public AWS parameters CDK reads for things like the ECS-optimized AMI and current Lambda runtimes.

### `CdkBootstrapAssumeRole`

```json
sts:AssumeRole on arn:aws:iam::*:role/cdk-*
```

CDK v2 runs `cdk deploy` with **role chaining**: your user assumes `cdk-*-deploy-role-*`, which then provisions via `cdk-*-cfn-exec-role-*`. File / image publishing roles handle asset upload to S3 / ECR. This statement is strictly the assume-role hop — the actual deploy permissions live on those bootstrap roles, which `cdk bootstrap` provisioned when you ran it.

### `CloudFormationPatternStacks`

```json
cloudformation:* on stack/AgenticStreamingPattern-* + stack/CDKToolkit
```

Full CloudFormation lifecycle (create, update, delete, change-sets, tags, describe) scoped to stacks named `AgenticStreamingPattern-*` plus `CDKToolkit` (the bootstrap stack). Without the `CDKToolkit` path, `cdk bootstrap` fails.

### `IamRoleLifecycleForPattern`

```json
iam:CreateRole|Delete|Update|Tag|Pass + policy attach/put/detach/delete
on arn:aws:iam::*:role/AgenticStreamingPattern-* and arn:aws:iam::*:role/cdk-*
```

CDK creates task roles, execution roles, seeder lambda roles, and CDK bootstrap roles. All are named with the pattern prefix or the `cdk-*` prefix. `iam:PassRole` is needed so CloudFormation can hand the roles to ECS / Lambda / etc. on create.

### `IamServiceLinkedRolesForManagedServices`

```json
iam:CreateServiceLinkedRole on * with condition iam:AWSServiceName in [ecs, elbv2, asg, bedrock, cognito-idp]
```

Service-linked roles are narrow by nature — the condition key restricts creation to exactly the services this pattern provisions. If the relevant SLR already exists in the account, `CreateServiceLinkedRole` is a no-op; this is a belt-and-braces grant for fresh accounts.

### `Ec2Vpc`

```json
ec2:* on *  (VPC, subnets, route tables, IGW, SG, endpoints, flow logs)
```

EC2 does not support resource-level IAM on most VPC shapes (subnet, route table, IGW, NAT Gateway, SG, VPC endpoint — all are `*` in practice). We scope by action list rather than resource. The action list is deliberately narrow — no `ec2:RunInstances`, no `ec2:*Network*` beyond the VPC primitives, no EBS, no EC2 Image Builder. The pattern cannot launch an EC2 instance through this policy; it can only provision the VPC shape, NAT Gateway, and its endpoints.

### `DynamoDbPatternTables`

```json
dynamodb:CreateTable|Delete|Update|Describe|UpdateContinuousBackups|TTL|Tag
on arn:aws:dynamodb:*:*:table/AgenticStreamingPattern-*/**
```

Tight scope to the pattern's tables. `UpdateContinuousBackups` is needed to toggle PITR on at create time; `UpdateTimeToLive` is needed for the Sessions and Messages TTL attribute.

### `EcrPatternRepos` + `EcrAuthorizationToken`

```json
ecr:*                     on repo agentic-streaming-pattern/* and cdk-*
ecr:GetAuthorizationToken on *
```

Two statements because `GetAuthorizationToken` is account-scoped, not repo-scoped — the ECR CLI cannot get a token for a specific repo. Everything else (repository lifecycle, image push, layer upload, scan config) is narrowed to the pattern's repos plus CDK's asset repo.

### `EcsCluster`

```json
ecs:* on *  (scoped via condition ecs:cluster where applicable)
```

Cluster create/delete/update, task-definition register/deregister, service lifecycle. The `ecs:cluster` condition narrows service-level actions to clusters named `agentic-streaming-pattern*`. Resource-level IAM on `RegisterTaskDefinition` is account-wide by nature of the API; the task-definition _family_ ARN is only created on first register.

### `ServiceDiscovery`

```json
servicediscovery:*  on *
```

`AgentStack` registers a `PrivateDnsNamespace` `asp.internal` and a Cloud Map service `agent` inside it for DNS-based service discovery. The frontend resolves `agent.asp.internal` to the agent task's private IP via VPC DNS. Cloud Map is an account-scoped service; we keep the action list narrow rather than scoping resources.

### `Elbv2`

```json
elasticloadbalancing:*  on *  (load balancer, target group, listener, rule lifecycle)
```

ELBv2 ARNs embed a generated id (`app/<name>/<hash>`), which does not align with a pattern prefix. The policy scopes by action rather than resource. The action list excludes classic-load-balancer actions that this pattern never uses.

### `CloudWatchLogs`

```json
logs:CreateLogGroup|Delete|PutRetention|AssociateKmsKey|TagResource|*QueryDefinition  on *
```

Log groups used by the pattern (`/asp/agent`, `/asp/frontend`, `/asp/seeder/*`) do not share a single ARN prefix convenient for scoping. `ObservabilityStack` also installs saved Log Insights queries via `Put/DeleteQueryDefinition`. Not a hot area for abuse — log-group lifecycle has limited blast radius — so we leave the resource as `*`.

### `CloudWatchMetricsAndDashboards`

```json
cloudwatch:PutDashboard|DeleteDashboards|PutMetricAlarm|DeleteAlarms|TagResource  on *
```

Alarm and dashboard ARNs are not pattern-prefixed (they carry a CDK-generated logical id). We narrow by action rather than resource.

### `Sns`

```json
sns:CreateTopic|Delete|GetAttrs|Subscribe|TagResource  on arn:aws:sns:*:*:AgenticStreamingPattern-*
```

The observability alarms publish to a topic the pattern creates. Scoped by ARN prefix.

### `SecretsManagerPatternSecrets`

```json
secretsmanager:Create|Delete|Update|Describe|GetSecretValue|PutSecretValue|*Policy|Tag
on * with condition secretsmanager:Name like agentic-streaming-pattern/* or AgenticStreamingPattern-*
```

Secrets Manager supports resource-level scoping only on some actions; `CreateSecret` for example is resource-`*` by API. The `secretsmanager:Name` condition key lets us narrow the whole statement to our naming prefix regardless of the API's ARN-granularity quirks.

### `CognitoIdp`

```json
cognito-idp:Create|Delete|Update|Describe|Set*|Tag  on *  (pool, client, domain lifecycle)
```

Cognito User Pool ARNs carry a generated pool id, not a name prefix — so resource-level scoping is not useful at the deployer level. The action list excludes end-user-mutating verbs (`AdminCreateUser`, `AdminSetUserPassword`, `AdminDeleteUser`). The policy can create and destroy pools; it cannot administer users within them.

### `KmsCmkLifecycle`

```json
kms:CreateKey|CreateAlias|PutKeyPolicy|EnableKeyRotation|ScheduleKeyDeletion|Tag  on *
```

`kms:CreateKey` is inherently account-scoped (no ARN exists until you create). After creation the key's policy governs its own use. Deleting a CMK is slow by design (`ScheduleKeyDeletion` has a 7–30 day window) so accidental destruction is recoverable.

### `AcmCertificate`

```json
acm:RequestCertificate|Describe|Delete|AddTagsToCertificate  on *
```

ACM cert ARNs embed a generated id; not useful to scope by prefix. `RequestCertificate` is what `EdgeStack` uses for the DNS-validated cert against your `asp:appDomain`.

### `Route53IfHostedZoneUsed`

```json
route53:GetHostedZone|List|ChangeResourceRecordSets|GetChange  on *
```

Needed only if you set `asp:hostedZoneId` + `asp:hostedZoneName` — CDK creates the ACM validation CNAME in Route 53 on your behalf. Without those context keys, the validation CNAME is created manually at your DNS provider and this statement is unused.

### `S3AssetAndAccessLogBuckets`

```json
s3:*Bucket|*Object|*Multipart  on arn:aws:s3:::cdk-* and arn:aws:s3:::agenticstreamingpattern-*
```

Two buckets in the policy's scope: CDK's asset bucket (`cdk-*`), created by `cdk bootstrap`, and the ALB access-logs bucket (`agenticstreamingpattern-*`), created by `EdgeStack`. S3 bucket names are globally unique and lowercase; the pattern's bucket-name format is `agenticstreamingpattern-edge-alblogs<hash>`, hence the lowercase prefix.

### `LambdaForSeederCustomResource`

```json
lambda:CreateFunction|Delete|Update*|Get|Invoke|*Permission|Tag
on arn:aws:lambda:*:*:function:AgenticStreamingPattern-* and :layer:*
```

`DataStack` provisions a Python Lambda as a CFN custom resource to run the seeder. The layer wildcard covers the AWS-managed `AWSSDKPandas-Python312` layer attached for numpy/scipy.

### `ApplicationAutoScaling`

```json
application-autoscaling:*  on *
```

`AgentStack` and `FrontendStack` both register scalable targets on the ECS services and attach CPU-target-tracking policies. Application Auto Scaling does not support resource-level IAM.

## What the policy deliberately does **not** grant

- **No `iam:*User*`** — cannot create IAM users. Pattern does not need them.
- **No `ec2:RunInstances`** — cannot launch EC2 instances. Pattern is Fargate-only.
- **No `rds:*`** — no RDS usage in v1.
- **No `bedrock:*Model*` admin actions** — Bedrock model access is granted via the Bedrock console by a separate principal (see [`DEPLOYMENT.md`](./DEPLOYMENT.md) §2.2). The deployer cannot bypass that manual approval.
- **No `dynamodb:*Item*`** — the deployer cannot read or write table data. Runtime access is via the task roles, which this policy creates but does not use.
- **No `organizations:*`, `sso:*`, `iam:*Policy*` on managed policies outside `cdk-*`, `config:*`, `guardduty:*`, `securityhub:*`** — the pattern does not touch org-level or security-plane services.

## Widening the policy

If a future feature or a cdk-bootstrap version bump introduces a new API, `cdk deploy` fails with a specific `AccessDenied` error naming the action. Add that action to the relevant statement rather than broadening to `*:*`. The service-control-plane principles above (name prefix, ARN scoping, condition keys) apply to every addition.

## Summary

The deployer policy is a review artifact as much as an operational one. It tells a security team: "here are the exact permissions this pattern needs, narrowed by name, to provision itself." That narrowing is what makes the pattern a reference rather than a demo.
