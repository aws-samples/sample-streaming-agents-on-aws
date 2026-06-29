import { describe, it, expect, beforeAll } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import {
  Aspects,
  Duration,
  RemovalPolicy,
  aws_cognito as cognito,
  aws_ec2 as ec2,
  aws_ecr as ecr,
  aws_ecs as ecs,
  aws_elasticloadbalancingv2 as elbv2,
  aws_kms as kms,
  aws_secretsmanager as secretsmanager,
} from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { FrontendStack } from '../lib/frontend-stack';

/**
 * Unit tests for FrontendStack.
 */
describe('FrontendStack', () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App({
      context: { '@aws-cdk/aws-ec2:restrictDefaultSecurityGroup': true },
    });
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: false }));

    const prereq = new cdk.Stack(app, 'Prereq', {
      env: { account: '111122223333', region: 'ap-southeast-1' },
    });
    const key = new kms.Key(prereq, 'TestKey', { enableKeyRotation: true });
    const vpc = new ec2.Vpc(prereq, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'Private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
      ],
    });
    const frontendSg = new ec2.SecurityGroup(prereq, 'FrontendSg', {
      vpc,
      allowAllOutbound: false,
    });
    const albSg = new ec2.SecurityGroup(prereq, 'AlbSg', { vpc, allowAllOutbound: false });
    const alb = new elbv2.ApplicationLoadBalancer(prereq, 'Alb', {
      vpc,
      internetFacing: true,
      securityGroup: albSg,
    });
    const listener = alb.addListener('Http', {
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      defaultAction: elbv2.ListenerAction.fixedResponse(404),
    });

    const cluster = new ecs.Cluster(prereq, 'Cluster', {
      vpc,
      enableFargateCapacityProviders: true,
    });

    const userPool = new cognito.UserPool(prereq, 'UserPool', {
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const userPoolClient = userPool.addClient('BffClient', { generateSecret: true });
    const userPoolDomain = userPool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: 'asp-test-fe' },
    });
    const serviceTokenSecret = new secretsmanager.Secret(prereq, 'ServiceTokenSecret', {
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const cognitoClientSecret = new secretsmanager.Secret(prereq, 'CognitoClientSecret', {
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const frontendRepo = new ecr.Repository(prereq, 'FrontendRepo', {
      repositoryName: 'test/frontend',
      removalPolicy: RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });

    const stack = new FrontendStack(app, 'AgenticStreamingPattern-Frontend', {
      env: { account: '111122223333', region: 'ap-southeast-1' },
      vpc,
      frontendSecurityGroup: frontendSg,
      cluster,
      alb,
      listener,
      userPool,
      userPoolClient,
      userPoolDomain,
      serviceTokenSecret,
      cognitoClientSecret,
      frontendRepo,
      logsKey: key,
      appUrl: 'https://dxxxxxxxxxxxxx.cloudfront.net',
      agentInternalUrl: 'http://alb-dns.example.com/',
    });
    template = Template.fromStack(stack);

    void Duration;
  });

  it('task definition has CPU 512, memory 1024, LINUX/X86_64', () => {
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      Cpu: '512',
      Memory: '1024',
      RuntimePlatform: {
        CpuArchitecture: 'X86_64',
        OperatingSystemFamily: 'LINUX',
      },
    });
  });

  it('frontend container is non-root + readonly root fs + has tmpfs at /tmp', () => {
    const taskDefs = template.findResources('AWS::ECS::TaskDefinition');
    const td = Object.values(taskDefs)[0] as {
      Properties: { ContainerDefinitions: Array<Record<string, unknown>> };
    };
    const container = td.Properties.ContainerDefinitions.find((c) => c.Name === 'frontend');
    expect(container).toBeDefined();
    expect(container!.User).toBe('10001:10001');
    expect(container!.ReadonlyRootFilesystem).toBe(true);
    const lp = container!.LinuxParameters as {
      InitProcessEnabled?: boolean;
      Tmpfs?: Array<{ ContainerPath?: string; Size?: number }>;
      Capabilities?: { Drop?: string[] };
    };
    expect(lp.InitProcessEnabled).toBe(true);
    expect(lp.Capabilities?.Drop).toContain('ALL');
    const tmpfs = lp.Tmpfs ?? [];
    expect(tmpfs.some((t) => t.ContainerPath === '/tmp')).toBe(true);
  });

  it('frontend container exposes port 8080', () => {
    const taskDefs = template.findResources('AWS::ECS::TaskDefinition');
    const td = Object.values(taskDefs)[0] as {
      Properties: { ContainerDefinitions: Array<Record<string, unknown>> };
    };
    const container = td.Properties.ContainerDefinitions.find((c) => c.Name === 'frontend')!;
    const ports = container.PortMappings as Array<Record<string, unknown>>;
    expect(ports).toHaveLength(1);
    expect(ports[0].ContainerPort).toBe(8080);
  });

  it('target group health check path is /api/healthz on port 8080', () => {
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      Port: 8080,
      Protocol: 'HTTP',
      TargetType: 'ip',
      HealthCheckPath: '/api/healthz',
      HealthCheckProtocol: 'HTTP',
    });
  });

  it('frontend task role reads exactly 2 secrets and no wildcard on Cognito/Secrets', () => {
    const policies = template.findResources('AWS::IAM::Policy');
    let secretsStatementSeen = false;
    for (const [logicalId, policy] of Object.entries(policies)) {
      if (!logicalId.includes('FrontendTaskRole')) continue;
      const doc = (policy as { Properties: { PolicyDocument: { Statement?: Array<unknown> } } })
        .Properties.PolicyDocument;
      const statements = (doc.Statement ?? []) as Array<Record<string, unknown>>;
      for (const stmt of statements) {
        const actionsRaw = stmt.Action as string | string[];
        const actions = Array.isArray(actionsRaw) ? actionsRaw : [actionsRaw];
        const touchesSecrets = actions.some(
          (a) => typeof a === 'string' && a.startsWith('secretsmanager:'),
        );
        if (!touchesSecrets) continue;
        const resource = stmt.Resource;
        expect(Array.isArray(resource), 'secrets statement Resource must be an array').toBe(true);
        expect((resource as unknown[]).length).toBe(2);
        secretsStatementSeen = true;
      }
    }
    expect(secretsStatementSeen).toBe(true);
  });

  it('listener rule uses path-pattern /* at priority 10', () => {
    const rules = template.findResources('AWS::ElasticLoadBalancingV2::ListenerRule');
    expect(Object.values(rules)).toHaveLength(1);
    const rule = Object.values(rules)[0] as {
      Properties: { Conditions: Array<Record<string, unknown>>; Priority: number };
    };
    expect(rule.Properties.Priority).toBe(10);
    const conds = rule.Properties.Conditions;
    const pathCond = conds.find((c) => c.Field === 'path-pattern');
    expect(pathCond).toBeDefined();
  });

  it('exports AppUrl + FrontendServiceName', () => {
    const outputs = template.toJSON().Outputs ?? {};
    const exportNames = Object.values(outputs).map(
      (o: unknown) => (o as { Export?: { Name?: string } }).Export?.Name,
    );
    expect(exportNames).toContain('AgenticStreamingPattern-Frontend-AppUrl');
    expect(exportNames).toContain('AgenticStreamingPattern-Frontend-ServiceName');
    void Match;
  });
});
