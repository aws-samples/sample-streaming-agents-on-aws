import { describe, it, expect, beforeAll } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import { Aspects, aws_kms as kms } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { EcrStack } from '../lib/ecr-stack';

/**
 * Unit tests for EcrStack (Task 7.6).
 *
 * Protects (R6.5):
 *  - `scanOnPush=true`
 *  - `imageTagMutability=IMMUTABLE`
 *  - KMS encryption with a customer-managed key
 *  - Lifecycle policy exists on both repos
 *  - Both expected repo names present
 */
describe('EcrStack', () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App({
      context: { '@aws-cdk/aws-ec2:restrictDefaultSecurityGroup': true },
    });
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: false }));

    const keyStack = new cdk.Stack(app, 'Key', {
      env: { account: '111122223333', region: 'ap-southeast-1' },
    });
    const key = new kms.Key(keyStack, 'TestKey', { enableKeyRotation: true });

    const stack = new EcrStack(app, 'AgenticStreamingPattern-Ecr', {
      env: { account: '111122223333', region: 'ap-southeast-1' },
      encryptionKey: key,
    });
    template = Template.fromStack(stack);
  });

  it('provisions exactly two repositories', () => {
    template.resourceCountIs('AWS::ECR::Repository', 2);
  });

  it('both repos have scan-on-push, immutable tags, KMS encryption', () => {
    template.allResourcesProperties('AWS::ECR::Repository', {
      ImageScanningConfiguration: { ScanOnPush: true },
      ImageTagMutability: 'IMMUTABLE',
      EncryptionConfiguration: { EncryptionType: 'KMS' },
    });
  });

  it('both expected repo names are present', () => {
    const repos = template.findResources('AWS::ECR::Repository');
    const names = Object.values(repos).map(
      (r) => (r as { Properties: { RepositoryName?: string } }).Properties.RepositoryName,
    );
    expect(names.sort()).toEqual([
      'agentic-streaming-pattern/agent',
      'agentic-streaming-pattern/frontend',
    ]);
  });

  it('both repos have a lifecycle policy', () => {
    const repos = template.findResources('AWS::ECR::Repository');
    for (const repo of Object.values(repos)) {
      const props = (repo as { Properties: Record<string, unknown> }).Properties;
      expect(props.LifecyclePolicy, 'repo must have LifecyclePolicy').toBeDefined();
    }
  });

  it('exports both repo URIs', () => {
    const outputs = template.toJSON().Outputs ?? {};
    const exportNames = Object.values(outputs).map(
      (o: unknown) => (o as { Export?: { Name?: string } }).Export?.Name,
    );
    expect(exportNames).toContain('AgenticStreamingPattern-Ecr-FrontendRepositoryUri');
    expect(exportNames).toContain('AgenticStreamingPattern-Ecr-AgentRepositoryUri');
  });
});
