import { describe, it, expect, beforeAll } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import { Aspects } from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { NetworkStack } from '../lib/network-stack';
import { DataStack } from '../lib/data-stack';
import { IdentityStack } from '../lib/identity-stack';
import { EcrStack } from '../lib/ecr-stack';
import { EdgeStack } from '../lib/edge-stack';
import { AgentStack } from '../lib/agent-stack';
import { FrontendStack } from '../lib/frontend-stack';
import { ObservabilityStack } from '../lib/observability-stack';

/**
 * Full-app cdk-nag regression test (Tasks 7.8 + 8.5.8).
 *
 * Synthesizes all eight stacks together with AwsSolutionsChecks applied,
 * then scans the resulting annotations for any unsuppressed ERROR-level
 * finding. Runs twice — once with a custom domain, once without — to
 * assert both EdgeStack modes stay nag-clean.
 */
function synthAndCollect(opts: { withDomain: boolean }): Array<{
  stackName: string;
  message: string;
  id: string;
}> {
  const collected: Array<{ stackName: string; message: string; id: string }> = [];
  const app = new cdk.App({
    context: {
      '@aws-cdk/aws-ec2:restrictDefaultSecurityGroup': true,
      ...(opts.withDomain ? { 'asp:appDomain': 'agent.example.com' } : {}),
    },
  });
  Aspects.of(app).add(new AwsSolutionsChecks({ verbose: false }));

  const env = { account: '111122223333', region: 'ap-southeast-1' };

  const network = new NetworkStack(app, 'Asp-Network', { env });
  const data = new DataStack(app, 'Asp-Data', { env, encryptionKey: network.logsKey });
  const ecrStack = new EcrStack(app, 'Asp-Ecr', { env, encryptionKey: network.logsKey });
  const edge = new EdgeStack(app, 'Asp-Edge', {
    env,
    vpc: network.vpc,
    albSecurityGroup: network.albSecurityGroup,
  });
  // Identity depends on edge.appUrl (resolves via Fn::GetAtt / Fn::Join
  // tokens across stacks; synth doesn't need it resolved to a literal).
  const identity = new IdentityStack(app, 'Asp-Identity', {
    env,
    encryptionKey: network.logsKey,
    callbackUrls: [`${edge.appUrl}/api/auth/callback`],
    logoutUrls: [`${edge.appUrl}/api/auth/logout`],
  });
  const agent = new AgentStack(app, 'Asp-Agent', {
    env,
    vpc: network.vpc,
    agentSecurityGroup: network.agentSecurityGroup,
    sessionsTable: data.sessionsTable,
    messagesTable: data.messagesTable,
    domainTables: data.domainTables,
    serviceTokenSecret: identity.serviceTokenSecret,
    userPool: identity.userPool,
    agentRepo: ecrStack.agentRepo,
    logsKey: network.logsKey,
  });
  const frontend = new FrontendStack(app, 'Asp-Frontend', {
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
    frontendRepo: ecrStack.frontendRepo,
    logsKey: network.logsKey,
    appUrl: edge.appUrl,
    appDomain: edge.appDomain,
    agentInternalUrl: agent.agentInternalUrl,
  });

  const observability = new ObservabilityStack(app, 'Asp-Observability', {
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
  });

  const stacks = [network, data, identity, ecrStack, edge, agent, frontend, observability];
  for (const stack of stacks) {
    const errors = Annotations.fromStack(stack).findError('*', Match.anyValue());
    for (const e of errors) {
      const msg = typeof e.entry.data === 'string' ? e.entry.data : JSON.stringify(e.entry.data);
      collected.push({ stackName: stack.stackName, message: msg, id: e.id });
    }
  }
  return collected;
}

describe('cdk-nag full-app gate — custom-domain mode', () => {
  let errors: Array<{ stackName: string; message: string; id: string }>;
  beforeAll(() => {
    errors = synthAndCollect({ withDomain: true });
  });
  it('has zero unsuppressed cdk-nag errors with asp:appDomain set', () => {
    if (errors.length > 0) {
      const preview = errors
        .slice(0, 30)
        .map((e) => `  - [${e.stackName}] ${e.id}\n      ${e.message}`)
        .join('\n');
      // eslint-disable-next-line no-console
      console.error(`[custom-domain] Found ${errors.length} unsuppressed cdk-nag errors:\n${preview}\n`);
    }
    expect(errors).toHaveLength(0);
  });
});

describe('cdk-nag full-app gate — CloudFront default mode', () => {
  let errors: Array<{ stackName: string; message: string; id: string }>;
  beforeAll(() => {
    errors = synthAndCollect({ withDomain: false });
  });
  it('has zero unsuppressed cdk-nag errors without asp:appDomain', () => {
    if (errors.length > 0) {
      const preview = errors
        .slice(0, 30)
        .map((e) => `  - [${e.stackName}] ${e.id}\n      ${e.message}`)
        .join('\n');
      // eslint-disable-next-line no-console
      console.error(`[cloudfront] Found ${errors.length} unsuppressed cdk-nag errors:\n${preview}\n`);
    }
    expect(errors).toHaveLength(0);
  });
});
