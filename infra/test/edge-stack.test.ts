import { describe, it, expect, beforeAll } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import { Aspects, aws_ec2 as ec2 } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { EdgeStack } from '../lib/edge-stack';

function makeApp(opts: { withDomain: boolean }): Template {
  const app = new cdk.App({
    context: {
      '@aws-cdk/aws-ec2:restrictDefaultSecurityGroup': true,
      ...(opts.withDomain ? { 'asp:appDomain': 'agent.example.com' } : {}),
    },
  });
  Aspects.of(app).add(new AwsSolutionsChecks({ verbose: false }));

  const prereq = new cdk.Stack(app, 'Prereq', {
    env: { account: '111122223333', region: 'ap-southeast-1' },
  });
  const vpc = new ec2.Vpc(prereq, 'Vpc', {
    maxAzs: 2,
    natGateways: 0,
    subnetConfiguration: [
      { name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
      { name: 'Private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
    ],
  });
  const albSg = new ec2.SecurityGroup(prereq, 'AlbSg', { vpc, allowAllOutbound: false });

  const stack = new EdgeStack(
    app,
    opts.withDomain ? 'AgenticStreamingPattern-Edge' : 'AgenticStreamingPattern-Edge-NoDomain',
    {
      env: { account: '111122223333', region: 'ap-southeast-1' },
      vpc,
      albSecurityGroup: albSg,
    },
  );
  return Template.fromStack(stack);
}

describe('EdgeStack — custom-domain mode', () => {
  let template: Template;
  beforeAll(() => { template = makeApp({ withDomain: true }); });

  it('provisions one ALB', () => {
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 1);
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      Scheme: 'internet-facing',
      Type: 'application',
      LoadBalancerAttributes: Match.arrayWith([
        Match.objectLike({ Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' }),
      ]),
    });
  });

  it('provisions an ACM certificate', () => {
    template.resourceCountIs('AWS::CertificateManager::Certificate', 1);
    template.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: 'agent.example.com',
      ValidationMethod: 'DNS',
    });
  });

  it('creates HTTPS:443 listener + HTTP:80 redirect', () => {
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::Listener', 2);
  });

  it('does not provision a CloudFront distribution', () => {
    template.resourceCountIs('AWS::CloudFront::Distribution', 0);
  });
});

describe('EdgeStack — CloudFront default mode', () => {
  let template: Template;
  beforeAll(() => { template = makeApp({ withDomain: false }); });

  it('provisions one ALB', () => {
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 1);
  });

  it('creates one HTTP:8080 listener', () => {
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::Listener', 1);
    const listeners = template.findResources('AWS::ElasticLoadBalancingV2::Listener');
    const l = Object.values(listeners)[0] as { Properties: Record<string, unknown> };
    expect(l.Properties.Protocol).toBe('HTTP');
    expect(l.Properties.Port).toBe(8080);
  });

  it('does not provision an ACM certificate', () => {
    template.resourceCountIs('AWS::CertificateManager::Certificate', 0);
  });

  it('provisions CloudFront distribution', () => {
    template.resourceCountIs('AWS::CloudFront::Distribution', 1);
  });

  it('outputs CloudFront domain + AppUrl', () => {
    const outputs = template.toJSON().Outputs ?? {};
    const exportNames = Object.values(outputs).map(
      (o: unknown) => (o as { Export?: { Name?: string } }).Export?.Name,
    );
    expect(exportNames).toContain('AgenticStreamingPattern-Edge-CloudFrontDomainName');
    expect(exportNames).toContain('AgenticStreamingPattern-Edge-AppUrl');
  });
});

describe('EdgeStack — access-logs bucket', () => {
  let template: Template;
  beforeAll(() => { template = makeApp({ withDomain: true }); });

  it('access-logs bucket has BlockPublicAccess + SSE', () => {
    const buckets = template.findResources('AWS::S3::Bucket');
    const b = Object.values(buckets)[0] as { Properties: Record<string, unknown> };
    const pab = b.Properties.PublicAccessBlockConfiguration as Record<string, boolean>;
    expect(pab.BlockPublicAcls).toBe(true);
    expect(pab.BlockPublicPolicy).toBe(true);
    expect(pab.IgnorePublicAcls).toBe(true);
    expect(pab.RestrictPublicBuckets).toBe(true);
    expect(b.Properties.BucketEncryption).toBeDefined();
  });

  it('bucket policy denies unencrypted transport', () => {
    const policies = template.findResources('AWS::S3::BucketPolicy');
    const hasSecureTransport = Object.values(policies).some((p) => {
      const doc = (p as { Properties: { PolicyDocument: { Statement?: Array<unknown> } } })
        .Properties.PolicyDocument;
      return JSON.stringify(doc).includes('aws:SecureTransport');
    });
    expect(hasSecureTransport).toBe(true);
  });
});
