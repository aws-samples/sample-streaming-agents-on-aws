# Cost

Monthly cost estimate for the pattern at three usage tiers. Numbers use **public AWS pricing for `us-east-1`** as a stable reference; `ap-southeast-1` (the pattern default) is typically within 10–15% of these figures.

All numbers rounded to the nearest dollar. Confirm against the [AWS Pricing Calculator](https://calculator.aws/) before you commit a budget — pricing changes, and your traffic pattern will differ from ours.

## 1. Baseline — idle cost floor

What you pay with no chat traffic at all. The pattern is **not** scale-to-zero — Fargate's min task count is 1 per service.

| Component          | Config                                            | ~ $/month        |
| ------------------ | ------------------------------------------------- | ---------------- |
| Fargate (agent)    | 1 task × 1 vCPU × 2 GB × 730 hr                   | ~$30             |
| Fargate (frontend) | 1 task × 0.5 vCPU × 1 GB × 730 hr                 | ~$15             |
| ALB                | Hourly + ~minimal LCUs                            | ~$18             |
| CloudWatch Logs    | 30d retention, ingestion trivial at idle          | ~$1              |
| CloudWatch alarms  | 11 alarms × $0.10                                 | ~$1              |
| VPC endpoints      | 9 interface endpoints × $0.01/hr × 2 AZs × 730 hr | ~$130            |
| Secrets Manager    | 2 secrets × $0.40                                 | ~$1              |
| DynamoDB on-demand | No reads, no writes → no idle cost                | $0               |
| Bedrock            | No invocations → no cost                          | $0               |
| KMS                | 1 CMK + alias                                     | ~$1              |
| Cognito            | Under 50 MAU free tier                            | $0               |
| **Baseline total** |                                                   | **~$195–215/mo** |

The dominant idle cost is the **VPC interface endpoints**. They are not optional — removing them means adding a NAT Gateway (~$32/mo plus data processing), or sacrificing the no-Internet-egress posture. Of the two, the endpoints are cheaper for most patterns and are the security posture the spec commits to.

## 2. Demo tier — ~100 conversations/month, 10 concurrent

Development sandbox for a small team. Stays roughly at baseline.

| Component                 | Additional on top of baseline                                                               | ~ $/month    |
| ------------------------- | ------------------------------------------------------------------------------------------- | ------------ |
| Bedrock Claude 3.5 Sonnet | 100 turns × ~3,000 input tok + ~1,000 output tok = 300k in, 100k out, ~$0.90 in + $1.50 out | ~$3          |
| DynamoDB                  | ~500 read units + ~200 write units total                                                    | <$1          |
| CloudWatch Logs ingest    | ~500 MB total                                                                               | ~$0.25       |
| **Demo tier total**       |                                                                                             | **~$200/mo** |

## 3. Light prod — 10k conversations/month, 50 concurrent peak

Pilot deployment. Fargate stays on 1 task except during peak bursts; no infra scaling yet.

| Component                 | Additional on top of baseline                                         | ~ $/month    |
| ------------------------- | --------------------------------------------------------------------- | ------------ |
| Bedrock Claude 3.5 Sonnet | 10k turns × ~4k in + ~1.5k out = 40M in, 15M out; ~$120 in + $225 out | ~$345        |
| Fargate bursts            | ~10 hr/month at 2 tasks instead of 1 (agent)                          | ~$1          |
| DynamoDB                  | 10k sessions × ~40 writes + ~60 reads; on-demand                      | ~$3          |
| CloudWatch Logs           | ~10 GB ingest                                                         | ~$5          |
| **Light prod total**      |                                                                       | **~$555/mo** |

## 4. Medium prod — 100k conversations/month

Production with real users. Bedrock tokens dominate by a wide margin.

| Component                 | Additional on top of baseline                            | ~ $/month      |
| ------------------------- | -------------------------------------------------------- | -------------- |
| Bedrock Claude 3.5 Sonnet | 100k turns × ~4k in + ~1.5k out; ~$1,200 in + $2,250 out | ~$3,450        |
| Fargate autoscaling       | Sustained 2–3 tasks on agent, ~2 on frontend             | ~$60           |
| DynamoDB                  | 100k sessions × ~40 writes + ~60 reads                   | ~$30           |
| CloudWatch Logs           | ~100 GB ingest                                           | ~$50           |
| S3 access logs            | Modest ALB log volume                                    | ~$2            |
| **Medium prod total**     |                                                          | **~$3,800/mo** |

Bedrock token cost is ~90% of the bill in medium prod. Everything else is rounding error next to it.

## 5. Cost-saver tips

- **Swap Claude Sonnet → Haiku.** Haiku is roughly 5–10× cheaper per token with acceptable quality for many agentic-chat tasks. Pass `-c asp:bedrockModelArn=arn:aws:bedrock:<region>::foundation-model/anthropic.claude-3-haiku-20240307-v1:0` on `cdk deploy`. For the medium-prod tier above, that drops Bedrock cost from ~$3,450 to ~$400–700.
- **Drop CloudWatch retention to 7 days in dev.** Pass a `logRetentionDays` override or edit the log group constructs. Retained-log storage adds up past 90 days.
- **Delete the CMK on teardown.** Pass `-c asp:kmsRemovalPolicy=destroy` on a throwaway sandbox so `cdk destroy` schedules the CMK for deletion. Long-lived KMS keys are cheap ($1/mo each) but they accumulate if you spin up many copies.
- **Consolidate VPC endpoints.** The 9 interface endpoints × 2 AZs × $0.01/hr is the baseline's dominant line item. If you have multiple patterns deployed in the same account, share the endpoints across them rather than per-stack.
- **Single-AZ for dev sandboxes.** Not supported by default (NetworkStack provisions 2 AZs for production readiness), and running single-AZ means losing ALB's cross-AZ health-check story. Flagged as a potential dev-only toggle for a future task; not shipped today.

## 6. Honest floors

Two non-negotiable floors in v1:

1. **Fargate minimum = 1 task per service.** There is no scale-to-zero. A completely idle deploy still costs ~$45/mo just for Fargate + ALB.
2. **VPC interface endpoints = ~$130/mo.** They are the reason the pattern can stay off NAT; removing them would reintroduce an Internet egress path. This is the cost of the security posture.

Together, those put a hard floor of ~$200/mo on any deploy of the pattern, regardless of traffic. If you need truly zero idle cost, you're in a different architecture (Lambda + API Gateway with WebSockets, or app-runner with scale-to-zero) and should branch before this pattern, not trim it after.

## 7. References

- Design §11 / §13 — performance + dependency assumptions
- [AWS Pricing Calculator](https://calculator.aws/)
- [Bedrock pricing](https://aws.amazon.com/bedrock/pricing/) — check model-specific per-1k-token rates
- [Fargate pricing](https://aws.amazon.com/fargate/pricing/)
- [ALB pricing](https://aws.amazon.com/elasticloadbalancing/pricing/)

All figures above are indicative as of this document's commit date. Retarget via the Pricing Calculator for your region and expected traffic shape before sizing a budget.
