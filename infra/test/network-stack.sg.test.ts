import { describe, it, expect, beforeAll } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import { Aspects } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { NetworkStack } from '../lib/network-stack';

/**
 * Unit tests for NetworkStack's app security groups.
 *
 * Protects the least-privilege SG chain:
 *   Internet  -443-> sg-alb
 *   sg-alb    -8080-> sg-frontend
 *   sg-frontend -8080-> sg-agent
 *   sg-frontend, sg-agent -443-> 0.0.0.0/0 (via NAT + strategic endpoints)
 *   sg-frontend, sg-agent -443-> sg-endpoints (Bedrock + Secrets)
 *
 * Requirements: R6.7 (SG 0.0.0.0/0 only on ALB 443).
 */
describe('NetworkStack — app security groups', () => {
  let template: Template;
  let stack: NetworkStack;

  beforeAll(() => {
    const app = new cdk.App({
      context: { '@aws-cdk/aws-ec2:restrictDefaultSecurityGroup': true },
    });
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: false }));
    stack = new NetworkStack(app, 'AgenticStreamingPattern-Network', {
      env: { account: '111122223333', region: 'ap-southeast-1' },
    });
    template = Template.fromStack(stack);
  });

  it('exposes alb/frontend/agent SGs on the stack', () => {
    expect(stack.albSecurityGroup).toBeDefined();
    expect(stack.frontendSecurityGroup).toBeDefined();
    expect(stack.agentSecurityGroup).toBeDefined();
  });

  it('creates at least 4 named SGs (sg-endpoints + sg-alb + sg-frontend + sg-agent)', () => {
    const sgs = template.findResources('AWS::EC2::SecurityGroup');
    const named = Object.values(sgs).filter((r) => {
      const tags =
        ((r as { Properties: Record<string, unknown> }).Properties.Tags as
          | { Key: string; Value: string }[]
          | undefined) ?? [];
      return tags.some(
        (t) => t.Key === 'Name' && ['sg-alb', 'sg-frontend', 'sg-agent'].includes(t.Value),
      );
    });
    expect(named.length).toBe(3);
    // Plus the endpoint SG (has no Name tag, identified by description).
    const endpointSg = Object.values(sgs).find((r) => {
      const desc = (r as { Properties: Record<string, unknown> }).Properties
        .GroupDescription as string | undefined;
      return typeof desc === 'string' && desc.includes('endpoint security group');
    });
    expect(endpointSg).toBeDefined();
  });

  it('sg-alb is the only SG with 0.0.0.0/0 ingress, and only on 443', () => {
    const sgs = template.findResources('AWS::EC2::SecurityGroup');
    let openIngressCount = 0;
    for (const r of Object.values(sgs)) {
      const props = (r as { Properties: Record<string, unknown> }).Properties;
      const tags = (props.Tags as { Key: string; Value: string }[] | undefined) ?? [];
      const name = tags.find((t) => t.Key === 'Name')?.Value;
      const ingress =
        (props.SecurityGroupIngress as Array<Record<string, unknown>> | undefined) ?? [];
      for (const rule of ingress) {
        if (rule.CidrIp === '0.0.0.0/0') {
          openIngressCount += 1;
          expect(name, `unexpected SG ${name} carries 0.0.0.0/0 ingress`).toBe('sg-alb');
          expect(rule.FromPort).toBe(443);
          expect(rule.ToPort).toBe(443);
          expect(rule.IpProtocol).toBe('tcp');
        }
      }
    }
    expect(openIngressCount, 'exactly one 0.0.0.0/0 ingress rule expected').toBe(1);
  });

  it('has 8080 ingress edges (alb->frontend, frontend->agent)', () => {
    const ingress = template.findResources('AWS::EC2::SecurityGroupIngress');
    const port8080 = Object.values(ingress).filter((r) => {
      const props = (r as { Properties: Record<string, unknown> }).Properties;
      return props.FromPort === 8080 && props.ToPort === 8080 && props.IpProtocol === 'tcp';
    });
    expect(port8080.length).toBeGreaterThanOrEqual(2);
  });

  it('has 443 ingress edges onto sg-endpoints from sg-frontend and sg-agent', () => {
    const ingress = template.findResources('AWS::EC2::SecurityGroupIngress');
    const port443 = Object.values(ingress).filter((r) => {
      const props = (r as { Properties: Record<string, unknown> }).Properties;
      return props.FromPort === 443 && props.ToPort === 443 && props.IpProtocol === 'tcp';
    });
    expect(port443.length).toBeGreaterThanOrEqual(2);
  });

  it('exports the three SG IDs', () => {
    const outputs = template.toJSON().Outputs ?? {};
    const exportNames = Object.values(outputs).map(
      (o: unknown) => (o as { Export?: { Name?: string } }).Export?.Name,
    );
    for (const name of [
      'AgenticStreamingPattern-Network-AlbSecurityGroupId',
      'AgenticStreamingPattern-Network-FrontendSecurityGroupId',
      'AgenticStreamingPattern-Network-AgentSecurityGroupId',
    ]) {
      expect(exportNames, `missing export ${name}`).toContain(name);
    }
  });

  it('kms key policy authorises secretsmanager and dynamodb kms:ViaService', () => {
    const keys = template.findResources('AWS::KMS::Key');
    const key = Object.values(keys)[0] as { Properties: Record<string, unknown> } | undefined;
    expect(key).toBeDefined();
    const serialized = JSON.stringify(key!.Properties.KeyPolicy);
    expect(serialized).toContain('secretsmanager');
    expect(serialized).toContain('dynamodb');
    expect(serialized).toContain('kms:ViaService');
  });
});
