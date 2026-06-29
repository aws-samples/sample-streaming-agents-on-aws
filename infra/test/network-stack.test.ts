import { describe, it, expect, beforeAll } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import { Aspects } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { NetworkStack } from '../lib/network-stack';

/**
 * Unit tests for NetworkStack.
 *
 * The pattern uses a standard ALB+ECS+Fargate private-workload posture:
 * 2 AZs, public + private-with-egress subnets, one NAT gateway, plus
 * four strategic VPC endpoints (DynamoDB, S3, Bedrock, Secrets). The
 * assertions below protect that shape.
 */
describe('NetworkStack', () => {
  let template: Template;
  let templateJson: ReturnType<Template['toJSON']>;

  beforeAll(() => {
    const app = new cdk.App({
      context: {
        '@aws-cdk/aws-ec2:restrictDefaultSecurityGroup': true,
      },
    });
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: false }));

    const stack = new NetworkStack(app, 'AgenticStreamingPattern-Network', {
      env: { account: '111122223333', region: 'ap-southeast-1' },
    });
    template = Template.fromStack(stack);
    templateJson = template.toJSON();
  });

  it('creates exactly one VPC with DNS attrs and the default CIDR', () => {
    template.resourceCountIs('AWS::EC2::VPC', 1);
    template.hasResourceProperties('AWS::EC2::VPC', {
      CidrBlock: '10.42.0.0/16',
      EnableDnsHostnames: true,
      EnableDnsSupport: true,
    });
  });

  it('provisions exactly one NAT gateway (single-NAT topology)', () => {
    template.resourceCountIs('AWS::EC2::NatGateway', 1);
  });

  it('creates exactly 4 subnets (2 public + 2 private-with-egress)', () => {
    template.resourceCountIs('AWS::EC2::Subnet', 4);

    const subnets = template.findResources('AWS::EC2::Subnet');
    const bySubnetType = (value: string) =>
      Object.values(subnets).filter((s) => {
        const props = (s as { Properties?: Record<string, unknown> }).Properties ?? {};
        const tags = (props.Tags as { Key: string; Value: string }[] | undefined) ?? [];
        return tags.some((t) => t.Key === 'aws-cdk:subnet-type' && t.Value === value);
      });
    expect(bySubnetType('Public')).toHaveLength(2);
    expect(bySubnetType('Private')).toHaveLength(2);
  });

  it('has exactly two subnets with MapPublicIpOnLaunch=true', () => {
    const subnets = template.findResources('AWS::EC2::Subnet');
    const values = Object.values(subnets).map((s) => {
      const props = (s as { Properties: Record<string, unknown> }).Properties;
      return props.MapPublicIpOnLaunch;
    });
    const trueCount = values.filter((v) => v === true).length;
    const falseCount = values.filter((v) => v === false).length;
    expect(trueCount).toBe(2);
    expect(falseCount).toBe(2);
  });

  it('creates exactly one VPC-level flow log with ALL traffic', () => {
    template.resourceCountIs('AWS::EC2::FlowLog', 1);
    template.hasResourceProperties('AWS::EC2::FlowLog', {
      ResourceType: 'VPC',
      TrafficType: 'ALL',
      LogDestinationType: 'cloud-watch-logs',
    });
  });

  it('creates a KMS-encrypted log group for flow logs', () => {
    template.resourceCountIs('AWS::Logs::LogGroup', 1);
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      KmsKeyId: Match.anyValue(),
    });
  });

  it('retains flow log data for 30 days', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      RetentionInDays: 30,
      LogGroupName: Match.stringLikeRegexp('^/asp/vpc-flow-logs/'),
    });
  });

  it('creates exactly one CMK with automatic rotation enabled', () => {
    template.resourceCountIs('AWS::KMS::Key', 1);
    template.hasResourceProperties('AWS::KMS::Key', {
      EnableKeyRotation: true,
    });
    template.resourceCountIs('AWS::KMS::Alias', 1);
    template.hasResourceProperties('AWS::KMS::Alias', {
      AliasName: 'alias/agentic-streaming-pattern/cmk',
    });
  });

  it('declares VpcId and LogsKeyArn exports', () => {
    const outputs = templateJson.Outputs ?? {};
    const exportNames = Object.values(outputs).map(
      (o: unknown) => (o as { Export?: { Name?: string } }).Export?.Name,
    );
    for (const name of [
      'AgenticStreamingPattern-Network-VpcId',
      'AgenticStreamingPattern-Network-LogsKeyArn',
    ]) {
      expect(exportNames).toContain(name);
    }
  });

  it('has a stable set of resource types (shape smoke)', () => {
    const resources = templateJson.Resources ?? {};
    const counts = new Map<string, number>();
    for (const r of Object.values(resources)) {
      const t = (r as { Type: string }).Type;
      counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    expect(counts.get('AWS::EC2::VPC')).toBe(1);
    expect(counts.get('AWS::EC2::Subnet')).toBe(4);
    expect(counts.get('AWS::EC2::FlowLog')).toBe(1);
    expect(counts.get('AWS::Logs::LogGroup')).toBe(1);
    expect(counts.get('AWS::KMS::Key')).toBe(1);
    expect(counts.get('AWS::KMS::Alias')).toBe(1);
    expect(counts.get('AWS::EC2::NatGateway') ?? 0).toBe(1);
  });
});
