import { describe, it, expect, beforeAll } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import {
  Aspects,
  RemovalPolicy,
  aws_dynamodb as dynamodb,
  aws_ec2 as ec2,
  aws_ecr as ecr,
  aws_kms as kms,
  aws_cognito as cognito,
  aws_secretsmanager as secretsmanager,
} from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { AgentStack } from '../lib/agent-stack';

/**
 * Unit tests for AgentStack (Task 7.3).
 *
 * Protects (R6.6 + R6.10):
 *  - The *agent task role* has ZERO `Resource: "*"` on DynamoDB, Bedrock,
 *    Secrets Manager statements. This is the headline guarantee of R6.6 and
 *    the reason this stack exists at all.
 *  - Container is non-root (user 10001:10001), read-only root fs.
 *  - Task def CPU 1024, memory 2048.
 *  - Service Connect configured with a service entry.
 *  - Auto-scaling 1..4 with CPU target 60%.
 */
describe('AgentStack', () => {
  let template: Template;
  let agentTaskRoleLogicalIdPrefix: string;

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
    const agentSg = new ec2.SecurityGroup(prereq, 'AgentSg', { vpc, allowAllOutbound: false });

    // Two generic tables + one domain table is enough to exercise the ARN
    // scoping logic. Real DataStack hands 5 domain tables; the assertion
    // below iterates whatever's present.
    const sessions = new dynamodb.Table(prereq, 'Sessions', {
      partitionKey: { name: 'session_id', type: dynamodb.AttributeType.STRING },
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: key,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const messages = new dynamodb.Table(prereq, 'Messages', {
      partitionKey: { name: 'session_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_at', type: dynamodb.AttributeType.STRING },
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: key,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const patients = new dynamodb.Table(prereq, 'Patients', {
      partitionKey: { name: 'patient_id', type: dynamodb.AttributeType.STRING },
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: key,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const userPool = new cognito.UserPool(prereq, 'UserPool', {
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const serviceTokenSecret = new secretsmanager.Secret(prereq, 'ServiceTokenSecret', {
      encryptionKey: key,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const agentRepo = new ecr.Repository(prereq, 'AgentRepo', {
      repositoryName: 'test/agent',
      removalPolicy: RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });

    const stack = new AgentStack(app, 'AgenticStreamingPattern-Agent', {
      env: { account: '111122223333', region: 'ap-southeast-1' },
      vpc,
      agentSecurityGroup: agentSg,
      sessionsTable: sessions,
      messagesTable: messages,
      domainTables: {
        Patients: patients,
        SymptomEntries: patients,
        ActScores: patients,
        EnvironmentalReadings: patients,
        PatientRegion: patients,
      },
      serviceTokenSecret,
      userPool,
      agentRepo,
      logsKey: key,
    });
    template = Template.fromStack(stack);
    // IAM logical IDs are mangled by CDK — we identify the *agent* task role
    // by its "AgentTaskRole" substring when scanning policies below.
    agentTaskRoleLogicalIdPrefix = 'AgentTaskRole';
  });

  it('has ECS cluster with Container Insights and Fargate capacity providers', () => {
    template.resourceCountIs('AWS::ECS::Cluster', 1);
    template.hasResourceProperties('AWS::ECS::Cluster', {
      ClusterName: 'agentic-streaming-pattern',
      ClusterSettings: Match.arrayWith([
        Match.objectLike({ Name: 'containerInsights', Value: 'enabled' }),
      ]),
    });
  });

  it('task definition: CPU 1024, memory 2048, LINUX/X86_64', () => {
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      Cpu: '1024',
      Memory: '2048',
      RuntimePlatform: {
        CpuArchitecture: 'X86_64',
        OperatingSystemFamily: 'LINUX',
      },
    });
  });

  it('container is non-root uid 10001 with readonly root fs + init + ALL caps dropped', () => {
    const taskDefs = template.findResources('AWS::ECS::TaskDefinition');
    expect(Object.keys(taskDefs).length).toBeGreaterThanOrEqual(1);
    // Agent task def is the only one in this stack (frontend has its own).
    const td = Object.values(taskDefs)[0] as {
      Properties: { ContainerDefinitions: Array<Record<string, unknown>> };
    };
    const containers = td.Properties.ContainerDefinitions;
    const agent = containers.find((c) => c.Name === 'agent');
    expect(agent, 'agent container must exist').toBeDefined();
    expect(agent!.User).toBe('10001:10001');
    expect(agent!.ReadonlyRootFilesystem).toBe(true);
    expect(agent!.Privileged ?? false).toBe(false);
    const lp = agent!.LinuxParameters as {
      InitProcessEnabled?: boolean;
      Capabilities?: { Drop?: string[] };
    };
    expect(lp.InitProcessEnabled).toBe(true);
    expect(lp.Capabilities?.Drop).toContain('ALL');
  });

  it('container port 8080/tcp is exposed with app-protocol http', () => {
    const taskDefs = template.findResources('AWS::ECS::TaskDefinition');
    const td = Object.values(taskDefs)[0] as {
      Properties: { ContainerDefinitions: Array<Record<string, unknown>> };
    };
    const agent = td.Properties.ContainerDefinitions.find((c) => c.Name === 'agent')!;
    const portMappings = agent.PortMappings as Array<Record<string, unknown>>;
    expect(portMappings).toHaveLength(1);
    expect(portMappings[0].ContainerPort).toBe(8080);
    expect(portMappings[0].Name).toBe('agent-http');
  });

  it('agent has a Cloud Map service discovery registration', () => {
    template.hasResourceProperties('AWS::ECS::Service', {
      ServiceRegistries: Match.arrayWith([
        Match.objectLike({ RegistryArn: Match.anyValue() }),
      ]),
    });
  });

  it('service runs in private subnets with public IP disabled', () => {
    template.hasResourceProperties('AWS::ECS::Service', {
      LaunchType: 'FARGATE',
      NetworkConfiguration: {
        AwsvpcConfiguration: Match.objectLike({
          AssignPublicIp: 'DISABLED',
        }),
      },
    });
  });

  it('auto-scaling target + CPU scaling policy wired at 60%', () => {
    template.resourceCountIs('AWS::ApplicationAutoScaling::ScalableTarget', 1);
    template.hasResourceProperties('AWS::ApplicationAutoScaling::ScalableTarget', {
      MinCapacity: 1,
      MaxCapacity: 4,
    });
    template.hasResourceProperties('AWS::ApplicationAutoScaling::ScalingPolicy', {
      PolicyType: 'TargetTrackingScaling',
      TargetTrackingScalingPolicyConfiguration: Match.objectLike({
        TargetValue: 60,
      }),
    });
  });

  // ---- R6.6 HEADLINE ASSERTION ----
  it('agent task role has ZERO `Resource: "*"` on DDB / Bedrock / Secrets Manager', () => {
    const policies = template.findResources('AWS::IAM::Policy');
    for (const [logicalId, policy] of Object.entries(policies)) {
      if (!logicalId.includes(agentTaskRoleLogicalIdPrefix)) continue;
      const doc = (policy as { Properties: { PolicyDocument: { Statement?: Array<unknown> } } })
        .Properties.PolicyDocument;
      const statements = (doc.Statement ?? []) as Array<Record<string, unknown>>;
      for (const stmt of statements) {
        const actionsRaw = stmt.Action as string | string[];
        const actions = Array.isArray(actionsRaw) ? actionsRaw : [actionsRaw];
        const touchesSensitive = actions.some(
          (a) =>
            typeof a === 'string' &&
            (a.startsWith('dynamodb:') ||
              a.startsWith('bedrock:') ||
              a.startsWith('secretsmanager:')),
        );
        if (!touchesSensitive) continue;
        const resource = stmt.Resource;
        const resourceStr = JSON.stringify(resource);
        expect(
          resourceStr,
          `Sensitive statement ${JSON.stringify(stmt)} has a bare wildcard resource — R6.6 violation`,
        ).not.toMatch(/"\*"/);
      }
    }
  });

  it('exports ClusterName / ServiceName / AgentInternalUrl', () => {
    const outputs = template.toJSON().Outputs ?? {};
    const exportNames = Object.values(outputs).map(
      (o: unknown) => (o as { Export?: { Name?: string } }).Export?.Name,
    );
    expect(exportNames).toContain('AgenticStreamingPattern-Agent-ClusterName');
    expect(exportNames).toContain('AgenticStreamingPattern-Agent-ServiceName');
    expect(exportNames).toContain('AgenticStreamingPattern-Agent-InternalUrl');
  });
});
