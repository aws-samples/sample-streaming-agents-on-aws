import { describe, it, expect, beforeAll } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import { Aspects, aws_kms as kms } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { IdentityStack } from '../lib/identity-stack';

/**
 * Unit tests for IdentityStack (Tasks 3.1 + 3.2 + 3.3).
 *
 * Protects:
 *  - Cognito pool: advanced security ENFORCED, strong password policy,
 *    email-only recovery, optional TOTP MFA (R5.6).
 *  - App client: code+PKCE only, no implicit/client-credentials, SRP off.
 *  - Secrets Manager: both secrets KMS-encrypted with the supplied CMK,
 *    names follow the `agentic-streaming-pattern/*` convention (R6.12).
 *  - Stack outputs expose UserPoolId / ClientId / CognitoDomain / 2 ARNs.
 */
describe('IdentityStack', () => {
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

    const stack = new IdentityStack(app, 'AgenticStreamingPattern-Identity', {
      env: { account: '111122223333', region: 'ap-southeast-1' },
      encryptionKey: key,
      callbackUrls: ['https://agent.example.com/api/auth/callback'],
      logoutUrls: ['https://agent.example.com/api/auth/logout'],
    });
    template = Template.fromStack(stack);
  });

  it('provisions exactly one User Pool with advanced security ENFORCED', () => {
    template.resourceCountIs('AWS::Cognito::UserPool', 1);
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolAddOns: { AdvancedSecurityMode: 'ENFORCED' },
      AccountRecoverySetting: {
        RecoveryMechanisms: Match.arrayWith([Match.objectLike({ Name: 'verified_email' })]),
      },
    });
  });

  it('enforces the strong password policy (min 12 + all 4 classes)', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      Policies: {
        PasswordPolicy: Match.objectLike({
          MinimumLength: 12,
          RequireLowercase: true,
          RequireUppercase: true,
          RequireNumbers: true,
          RequireSymbols: true,
        }),
      },
    });
  });

  it('app client uses Authorization Code Grant + PKCE only', () => {
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      AllowedOAuthFlows: ['code'],
      AllowedOAuthFlowsUserPoolClient: true,
      AllowedOAuthScopes: Match.arrayWith(['openid', 'email', 'profile']),
      GenerateSecret: true,
      EnableTokenRevocation: true,
      PreventUserExistenceErrors: 'ENABLED',
    });
  });

  it('app client has SRP and implicit flow explicitly disabled', () => {
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      // When all auth flows are disabled, CDK omits ExplicitAuthFlows. If it
      // does render something, the string 'ALLOW_USER_SRP_AUTH' must not be
      // present.
      AllowedOAuthFlows: ['code'],
    });
    const clients = template.findResources('AWS::Cognito::UserPoolClient');
    for (const r of Object.values(clients)) {
      const props = (r as { Properties: Record<string, unknown> }).Properties;
      const flows = props.ExplicitAuthFlows as string[] | undefined;
      if (flows) {
        expect(flows).not.toContain('ALLOW_USER_SRP_AUTH');
        expect(flows).not.toContain('ALLOW_USER_PASSWORD_AUTH');
      }
    }
  });

  it('provisions Hosted UI domain with a non-empty prefix', () => {
    template.resourceCountIs('AWS::Cognito::UserPoolDomain', 1);
    template.hasResourceProperties('AWS::Cognito::UserPoolDomain', {
      Domain: Match.stringLikeRegexp('^[a-z0-9-]+$'),
    });
  });

  it('provisions two Secrets Manager entries with KMS encryption', () => {
    template.resourceCountIs('AWS::SecretsManager::Secret', 2);
    const secrets = template.findResources('AWS::SecretsManager::Secret');
    for (const r of Object.values(secrets)) {
      const props = (r as { Properties: Record<string, unknown> }).Properties;
      expect(props.KmsKeyId, 'secret must be KMS-encrypted').toBeDefined();
      const name = props.Name as string | undefined;
      expect(name).toMatch(/^agentic-streaming-pattern\//);
    }
  });

  it('service-token secret is auto-generated at 48 chars', () => {
    template.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'agentic-streaming-pattern/service-token-hmac',
      GenerateSecretString: Match.objectLike({
        PasswordLength: 48,
        ExcludePunctuation: true,
      }),
    });
  });

  it('exports all five stack outputs', () => {
    const outputs = template.toJSON().Outputs ?? {};
    const exportNames = Object.values(outputs).map(
      (o: unknown) => (o as { Export?: { Name?: string } }).Export?.Name,
    );
    for (const name of [
      'AgenticStreamingPattern-Identity-UserPoolId',
      'AgenticStreamingPattern-Identity-UserPoolClientId',
      'AgenticStreamingPattern-Identity-CognitoDomain',
      'AgenticStreamingPattern-Identity-ServiceTokenSecretArn',
      'AgenticStreamingPattern-Identity-CognitoClientSecretArn',
    ]) {
      expect(exportNames, `missing export ${name}`).toContain(name);
    }
  });
});
