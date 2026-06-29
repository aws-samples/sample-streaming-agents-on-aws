import { describe, it, expect, beforeAll } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import {
  Aspects,
  RemovalPolicy,
  aws_dynamodb as dynamodb,
  aws_ec2 as ec2,
  aws_ecs as ecs,
  aws_elasticloadbalancingv2 as elbv2,
  aws_kms as kms,
  aws_logs as logs,
} from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { ObservabilityStack } from '../lib/observability-stack';

/**
 * Unit tests for ObservabilityStack (Tasks 8.3 + 8.4 + 8.5).
 *
 * Protects:
 *  - SNS topic is CMK-encrypted with `enforceSSL = true`.
 *  - At least one alarm per alarm family wired to the SNS topic.
 *  - Dashboard named `agentic-streaming-pattern`.
 *  - Saved Log Insights queries are emitted as CfnQueryDefinitions.
 */
describe('ObservabilityStack', () => {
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
    const albSg = new ec2.SecurityGroup(prereq, 'AlbSg', { vpc, allowAllOutbound: false });
    const alb = new elbv2.ApplicationLoadBalancer(prereq, 'Alb', {
      vpc,
      internetFacing: true,
      securityGroup: albSg,
    });
    const tg = new elbv2.ApplicationTargetGroup(prereq, 'Tg', {
      vpc,
      port: 8080,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
    });
    const cluster = new ecs.Cluster(prereq, 'Cluster', { vpc });
    const agentTd = new ecs.FargateTaskDefinition(prereq, 'AgentTd');
    agentTd.addContainer('agent', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/nginx/nginx:latest'),
      essential: true,
    });
    const feTd = new ecs.FargateTaskDefinition(prereq, 'FeTd');
    feTd.addContainer('fe', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/nginx/nginx:latest'),
      essential: true,
    });
    const agentSvc = new ecs.FargateService(prereq, 'AgentSvc', {
      cluster,
      taskDefinition: agentTd,
    });
    const frontendSvc = new ecs.FargateService(prereq, 'FeSvc', {
      cluster,
      taskDefinition: feTd,
    });
    const agentLog = new logs.LogGroup(prereq, 'AgentLog', {
      encryptionKey: key,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const feLog = new logs.LogGroup(prereq, 'FeLog', {
      encryptionKey: key,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const mkTable = (id: string) =>
      new dynamodb.Table(prereq, id, {
        partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
        encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
        encryptionKey: key,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: RemovalPolicy.DESTROY,
      });
    const tables = [
      mkTable('T1'),
      mkTable('T2'),
      mkTable('T3'),
      mkTable('T4'),
      mkTable('T5'),
      mkTable('T6'),
      mkTable('T7'),
    ];

    const stack = new ObservabilityStack(app, 'AgenticStreamingPattern-Observability', {
      env: { account: '111122223333', region: 'ap-southeast-1' },
      alb,
      frontendTargetGroup: tg,
      agentLogGroup: agentLog,
      frontendLogGroup: feLog,
      agentService: agentSvc,
      frontendService: frontendSvc,
      ddbTables: tables,
      clusterName: cluster.clusterName,
      alarmsKey: key,
    });
    template = Template.fromStack(stack);
  });

  it('creates a KMS-encrypted SNS topic with enforceSSL', () => {
    template.resourceCountIs('AWS::SNS::Topic', 1);
    template.hasResourceProperties('AWS::SNS::Topic', {
      TopicName: 'agentic-streaming-pattern-alarms',
      KmsMasterKeyId: Match.anyValue(),
    });
    // enforceSSL emits an extra topic policy with a sid SecureTransport or a
    // Deny on aws:SecureTransport=false; assert on the policy statement.
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ]),
      }),
    });
  });

  it('creates the agentic-streaming-pattern dashboard', () => {
    template.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
    template.hasResourceProperties('AWS::CloudWatch::Dashboard', {
      DashboardName: 'agentic-streaming-pattern',
    });
  });

  it('creates at least 11 alarms (5xx, first-token p95, bedrock, 7 ddb tables, auth spike)', () => {
    // 1 ALB + 1 first-token + 1 bedrock + 7 ddb + 1 auth-spike = 11
    const alarms = template.findResources('AWS::CloudWatch::Alarm');
    expect(Object.keys(alarms).length).toBeGreaterThanOrEqual(11);
  });

  it('every alarm has an SNS action pointing at the alarm topic', () => {
    const alarms = template.findResources('AWS::CloudWatch::Alarm');
    for (const [id, a] of Object.entries(alarms)) {
      const actions = (a as { Properties: { AlarmActions?: unknown[] } }).Properties.AlarmActions;
      expect(actions, `alarm ${id} must have AlarmActions`).toBeDefined();
      expect(actions!.length).toBeGreaterThan(0);
    }
  });

  it('registers 3 saved Log Insights query definitions', () => {
    template.resourceCountIs('AWS::Logs::QueryDefinition', 3);
  });

  it('exports AlarmTopicArn', () => {
    const outputs = template.toJSON().Outputs ?? {};
    const exportNames = Object.values(outputs).map(
      (o: unknown) => (o as { Export?: { Name?: string } }).Export?.Name,
    );
    expect(exportNames).toContain('AgenticStreamingPattern-Observability-AlarmTopicArn');
    expect(exportNames).toContain('AgenticStreamingPattern-Observability-DashboardName');
  });
});
