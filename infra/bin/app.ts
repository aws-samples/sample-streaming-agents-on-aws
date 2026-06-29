#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { Aspects } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { NetworkStack } from '../lib/network-stack';
import { DataStack } from '../lib/data-stack';
import { IdentityStack } from '../lib/identity-stack';
import { EcrStack } from '../lib/ecr-stack';
import { EdgeStack } from '../lib/edge-stack';
import { AgentStack } from '../lib/agent-stack';
import { FrontendStack } from '../lib/frontend-stack';
import { ObservabilityStack } from '../lib/observability-stack';

const app = new cdk.App();

// cdk-nag — every stack gets the AwsSolutionsChecks rule pack applied in
// verbose mode. Any unsuppressed finding fails `cdk synth` in CI.
Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

const stackPrefix =
  (app.node.tryGetContext('asp:stackPrefix') as string | undefined) ?? 'AgenticStreamingPattern';

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION ?? 'ap-southeast-1',
};

// ---- Phase 1: Network (VPC, endpoints, SGs, CMK) ----
const network = new NetworkStack(app, `${stackPrefix}-Network`, {
  env,
  description: 'Network foundation: VPC, subnets, flow logs, KMS CMK for logs.',
});

// ---- Phase 2: Data (DynamoDB + seeder) ----
const data = new DataStack(app, `${stackPrefix}-Data`, {
  env,
  encryptionKey: network.logsKey,
  description: 'Data layer: DynamoDB tables (Sessions, Messages, domain) + seeder.',
});

// ---- Phase 7: ECR (image repos) ----
const ecr = new EcrStack(app, `${stackPrefix}-Ecr`, {
  env,
  encryptionKey: network.logsKey,
  description: 'ECR repositories: frontend + agent (scan-on-push, immutable, KMS-encrypted).',
});

// ---- Phase 7 + 8.5: Edge ----
// EdgeStack resolves the public URL. Two modes:
//  - No `asp:appDomain` context (default) → CloudFront in front of ALB;
//    `appUrl` is the CloudFront distribution domain.
//  - `asp:appDomain` set → ACM cert + ALB HTTPS listener on the custom domain.
// IdentityStack needs this URL to configure Cognito callback URLs, so Edge
// must come before Identity in the graph.
const edge = new EdgeStack(app, `${stackPrefix}-Edge`, {
  env,
  vpc: network.vpc,
  albSecurityGroup: network.albSecurityGroup,
  description:
    'Edge: public ALB + CloudFront-default (no domain) or ACM + custom HTTPS listener (with domain).',
});
edge.addDependency(network);

// ---- Phase 3: Identity (Cognito + Secrets Manager) ----
// Callback + logout URLs resolve from EdgeStack's appUrl. The Cognito
// callback contract is `/api/auth/callback`; logout is `/api/auth/logout`.
const identity = new IdentityStack(app, `${stackPrefix}-Identity`, {
  env,
  encryptionKey: network.logsKey,
  callbackUrls: [`${edge.appUrl}/api/auth/callback`],
  logoutUrls: [`${edge.appUrl}/`, `${edge.appUrl}/api/auth/logout`],
  description: 'Identity: Cognito User Pool + Hosted UI + app client, and Secrets Manager entries.',
});
identity.addDependency(edge);

// ---- Phase 7: Agent (ECS cluster + agent service) ----
const agent = new AgentStack(app, `${stackPrefix}-Agent`, {
  env,
  vpc: network.vpc,
  agentSecurityGroup: network.agentSecurityGroup,
  sessionsTable: data.sessionsTable,
  messagesTable: data.messagesTable,
  domainTables: data.domainTables,
  serviceTokenSecret: identity.serviceTokenSecret,
  userPool: identity.userPool,
  agentRepo: ecr.agentRepo,
  logsKey: network.logsKey,
  description:
    'Agent service: ECS cluster (shared), Fargate task, task role scoped to exact DDB/Bedrock/Secrets ARNs, Cloud Map DNS discovery at agent.asp.internal.',
});
agent.addDependency(network);
agent.addDependency(data);
agent.addDependency(identity);
agent.addDependency(ecr);

// ---- Phase 7: Frontend (BFF + UI on shared cluster, ALB target) ----
const frontend = new FrontendStack(app, `${stackPrefix}-Frontend`, {
  env,
  vpc: network.vpc,
  frontendSecurityGroup: network.frontendSecurityGroup,
  cluster: agent.cluster,
  alb: edge.alb,
  listener: edge.httpListener,
  userPool: identity.userPool,
  userPoolClient: identity.userPoolClient,
  userPoolDomain: identity.userPoolDomain,
  serviceTokenSecret: identity.serviceTokenSecret,
  cognitoClientSecret: identity.cognitoClientSecret,
  frontendRepo: ecr.frontendRepo,
  logsKey: network.logsKey,
  appUrl: edge.appUrl,
  appDomain: edge.appDomain,
  agentInternalUrl: agent.agentInternalUrl,
  description:
    'Frontend (Next.js BFF + UI) Fargate service sharing the ECS cluster, ALB path-based routing, task role scoped to Cognito + 2 Secrets Manager ARNs.',
});
frontend.addDependency(agent);
frontend.addDependency(edge);
frontend.addDependency(identity);

// ---- Phase 8: Observability (dashboard, alarms, SNS, saved queries) ----
const observability = new ObservabilityStack(app, `${stackPrefix}-Observability`, {
  env,
  alb: edge.alb,
  frontendTargetGroup: frontend.targetGroup,
  agentLogGroup: agent.agentLogGroup,
  frontendLogGroup: frontend.frontendLogGroup,
  agentService: agent.service,
  frontendService: frontend.frontendService,
  ddbTables: [data.sessionsTable, data.messagesTable, ...Object.values(data.domainTables)],
  clusterName: agent.cluster.clusterName,
  alarmsKey: network.logsKey,
  description:
    'Observability: CloudWatch dashboard, alarms on 5xx / first-token p95 / DDB + Bedrock throttles / auth.denied spike, KMS-encrypted SNS topic, Log Insights saved queries.',
});
observability.addDependency(edge);
observability.addDependency(agent);
observability.addDependency(frontend);
observability.addDependency(data);

app.synth();
