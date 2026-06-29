import { describe, it, expect, beforeAll } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import { Aspects } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { NetworkStack } from '../lib/network-stack';

/**
 * Unit tests for NetworkStack's strategic VPC endpoints.
 *
 * The pattern keeps 4 endpoints:
 *   - DynamoDB gateway
 *   - S3 gateway
 *   - Bedrock Runtime interface
 *   - Secrets Manager interface
 *
 * Other AWS services (ECR, Logs, Cognito, SSM) go over the NAT on their
 * public endpoints. This test enforces that posture.
 */
describe('NetworkStack — strategic VPC endpoints', () => {
  const region = 'ap-southeast-1';
  const account = '111122223333';
  let template: Template;
  let stack: NetworkStack;

  beforeAll(() => {
    const app = new cdk.App({
      context: {
        '@aws-cdk/aws-ec2:restrictDefaultSecurityGroup': true,
      },
    });
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: false }));
    stack = new NetworkStack(app, 'AgenticStreamingPattern-Network', {
      env: { account, region },
    });
    template = Template.fromStack(stack);
  });

  it('provisions exactly 2 gateway VPC endpoints (DynamoDB + S3)', () => {
    const endpoints = template.findResources('AWS::EC2::VPCEndpoint');
    const gateway = Object.values(endpoints).filter((r) => {
      const props = (r as { Properties: Record<string, unknown> }).Properties;
      return props.VpcEndpointType === 'Gateway';
    });
    expect(gateway).toHaveLength(2);
  });

  it('provisions exactly 2 interface VPC endpoints (Bedrock + Secrets)', () => {
    const endpoints = template.findResources('AWS::EC2::VPCEndpoint');
    const iface = Object.values(endpoints).filter((r) => {
      const props = (r as { Properties: Record<string, unknown> }).Properties;
      return props.VpcEndpointType === 'Interface';
    });
    expect(iface).toHaveLength(2);
  });

  const expectedInterfaceServices = ['bedrock-runtime', 'secretsmanager'];
  it.each(expectedInterfaceServices)(
    'has an interface endpoint for service matching %s',
    (servicePattern) => {
      template.hasResourceProperties('AWS::EC2::VPCEndpoint', {
        VpcEndpointType: 'Interface',
        ServiceName: Match.stringLikeRegexp(`com\\.amazonaws\\..*\\.${servicePattern}$`),
      });
    },
  );

  it('sets PrivateDnsEnabled=true on every interface endpoint', () => {
    const endpoints = template.findResources('AWS::EC2::VPCEndpoint');
    const iface = Object.entries(endpoints).filter(([, r]) => {
      const props = (r as { Properties: Record<string, unknown> }).Properties;
      return props.VpcEndpointType === 'Interface';
    });
    expect(iface.length).toBe(2);
    for (const [logicalId, r] of iface) {
      const props = (r as { Properties: Record<string, unknown> }).Properties;
      expect(
        props.PrivateDnsEnabled,
        `interface endpoint ${logicalId} should have PrivateDnsEnabled=true`,
      ).toBe(true);
    }
  });

  it('has exactly 4 VPCEndpoint resources total', () => {
    template.resourceCountIs('AWS::EC2::VPCEndpoint', 4);
  });

  it('exposes endpoint references on the stack for later stacks', () => {
    expect(stack.dynamoDbEndpoint).toBeDefined();
    expect(stack.s3Endpoint).toBeDefined();
    expect(stack.endpointSecurityGroup).toBeDefined();
    expect(stack.interfaceEndpoints).toBeDefined();
    const keys = Object.keys(stack.interfaceEndpoints).sort();
    expect(keys).toEqual(['bedrockRuntime', 'secretsManager'].sort());
  });
});
