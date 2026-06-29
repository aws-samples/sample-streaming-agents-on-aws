import {
  Stack,
  StackProps,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Tags,
  aws_cognito as cognito,
  aws_kms as kms,
  aws_secretsmanager as secretsmanager,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { NagSuppressions } from 'cdk-nag';

export interface IdentityStackProps extends StackProps {
  /**
   * KMS CMK used to encrypt Secrets Manager entries. Supplied by
   * `NetworkStack.logsKey`; Task 1.4 extended the key policy to authorise
   * Secrets Manager via `kms:ViaService`.
   */
  readonly encryptionKey: kms.IKey;
  /**
   * Cognito Hosted UI domain prefix. Must be globally unique in the region.
   * Default: derived from the stack name. Override via context `asp:cognitoDomainPrefix`
   * or by passing `domainPrefix` here.
   */
  readonly domainPrefix?: string;
  /**
   * Allowed callback URLs for the BFF. Required — resolved by `bin/app.ts`
   * from `EdgeStack.appUrl` (either the CloudFront default URL or the
   * customer's custom domain via `asp:appDomain`). There is no localhost
   * default: identity has to match the public entry point or the OIDC
   * redirect loop breaks.
   */
  readonly callbackUrls: string[];
  /**
   * Allowed logout URLs. Required — follows the same resolution path as
   * `callbackUrls`.
   */
  readonly logoutUrls: string[];
  /**
   * Whether to allow self sign-up. Default `true` so reviewers can exercise
   * the demo without admin-only provisioning. Customers flip this to false
   * in production.
   */
  readonly selfSignUpEnabled?: boolean;
}

/**
 * `IdentityStack` — Amazon Cognito User Pool + Hosted UI + app client,
 * plus Secrets Manager entries for the service-token HMAC and the Cognito
 * app-client secret.
 *
 * Scope (Tasks 3.1 + 3.2 + 3.3):
 *  - User Pool with advanced security enforced, strong password policy,
 *    optional TOTP MFA, email-only account recovery (R5.6).
 *  - Hosted UI on a regional Cognito domain. Callback/logout URLs come in via
 *    context; default to localhost so the stack deploys before the ALB exists.
 *  - App client configured for Authorization Code Grant + PKCE only (no
 *    implicit grant, no client credentials grant). Access/ID tokens: 60 min;
 *    refresh token: 30 days.
 *  - Secrets Manager: a generated 48-char HMAC for the BFF↔agent service
 *    token, KMS-encrypted with the shared CMK. The Cognito app-client secret
 *    is referenced via `userPoolClientSecret` (CDK exposes it as a
 *    `SecretValue` we can drop into a Secrets Manager entry).
 *
 * Design refs: §2.2 (auth flow), §5.6 (Cognito settings), §13.1 (pattern rationale).
 * Requirements: R5.1, R5.2, R5.6, R6.12 (all secrets in Secrets Manager).
 */
export class IdentityStack extends Stack {
  public readonly userPool: cognito.IUserPool;
  public readonly userPoolClient: cognito.IUserPoolClient;
  public readonly userPoolDomain: cognito.UserPoolDomain;
  public readonly serviceTokenSecret: secretsmanager.ISecret;
  public readonly cognitoClientSecret: secretsmanager.ISecret;

  constructor(scope: Construct, id: string, props: IdentityStackProps) {
    super(scope, id, props);

    const contextPrefix = this.node.tryGetContext('asp:cognitoDomainPrefix') as string | undefined;
    // Cognito domain prefix must be a resolved lowercase-alphanumeric-hyphen
    // string at synth time (no CDK tokens). Default is stable but
    // deliberately generic — customers override via context
    // (`asp:cognitoDomainPrefix`) for real deployments, since the prefix is
    // a globally unique subdomain of `auth.<region>.amazoncognito.com`.
    const DEFAULT_DOMAIN_PREFIX = 'asp-pattern-dev';
    const domainPrefix = (
      props.domainPrefix ??
      contextPrefix ??
      DEFAULT_DOMAIN_PREFIX
    ).toLowerCase();

    const callbackUrls = props.callbackUrls;
    const logoutUrls = props.logoutUrls;

    const selfSignUpEnabled = props.selfSignUpEnabled ?? true;

    // ---- User Pool ----
    const userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: `${this.stackName}-UserPool`,
      selfSignUpEnabled,
      signInAliases: { email: true, username: false },
      standardAttributes: {
        email: { required: true, mutable: false },
      },
      autoVerify: { email: true },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
        tempPasswordValidity: Duration.days(3),
      },
      mfa: cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { sms: false, otp: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      standardThreatProtectionMode: cognito.StandardThreatProtectionMode.FULL_FUNCTION,
      deletionProtection: false, // dev sandboxes; production overrides via context
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.userPool = userPool;

    // ---- Hosted UI domain (regional) ----
    const userPoolDomain = new cognito.UserPoolDomain(this, 'UserPoolDomain', {
      userPool,
      cognitoDomain: { domainPrefix },
    });
    this.userPoolDomain = userPoolDomain;

    // ---- App client: Authorization Code Grant + PKCE only ----
    const userPoolClient = new cognito.UserPoolClient(this, 'BffClient', {
      userPool,
      userPoolClientName: `${this.stackName}-BffClient`,
      generateSecret: true,
      oAuth: {
        flows: {
          authorizationCodeGrant: true,
          implicitCodeGrant: false,
          clientCredentials: false,
        },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls,
        logoutUrls,
      },
      authFlows: {
        userSrp: false,
        user: false,
        userPassword: false,
        custom: false,
        adminUserPassword: false,
      },
      preventUserExistenceErrors: true,
      accessTokenValidity: Duration.minutes(60),
      idTokenValidity: Duration.minutes(60),
      refreshTokenValidity: Duration.days(30),
      enableTokenRevocation: true,
    });
    this.userPoolClient = userPoolClient;

    // ---- Secrets Manager: service-token HMAC (generated) ----
    // 48-char (~288 bits of entropy) HMAC shared between BFF and agent for
    // request authentication. Rotation is manual in v1; Phase 9.5 documents
    // the rotation workflow.
    const serviceTokenSecret = new secretsmanager.Secret(this, 'ServiceTokenSecret', {
      secretName: 'agentic-streaming-pattern/service-token-hmac',
      description:
        'HMAC secret used by the BFF to sign X-Service-Token headers; verified by the agent service.',
      generateSecretString: {
        excludePunctuation: true,
        passwordLength: 48,
        requireEachIncludedType: false,
      },
      encryptionKey: props.encryptionKey,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    Tags.of(serviceTokenSecret).add('rotate', 'manual');
    this.serviceTokenSecret = serviceTokenSecret;

    // ---- Secrets Manager: Cognito app-client secret (mirrored) ----
    // Cognito exposes the app-client secret as a SecretValue we can write
    // into Secrets Manager. Doing so gives the BFF a single Secrets Manager
    // endpoint for all its secrets (service-token + Cognito client secret)
    // and lets us scope task-role permissions to known secret ARNs.
    const cognitoClientSecret = new secretsmanager.Secret(this, 'CognitoClientSecret', {
      secretName: 'agentic-streaming-pattern/cognito-client-secret',
      description:
        'Mirror of the Cognito app-client secret (generated on UserPoolClient creation).',
      secretStringValue: userPoolClient.userPoolClientSecret,
      encryptionKey: props.encryptionKey,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    Tags.of(cognitoClientSecret).add('rotate', 'manual');
    this.cognitoClientSecret = cognitoClientSecret;

    // ---- cdk-nag suppressions ----
    // AwsSolutions-COG2 — MFA is OPTIONAL by design (see §5.6).
    // AwsSolutions-COG8 — Cognito Plus tier is a paid feature. The pattern
    //   uses the free tier with FULL_FUNCTION threat protection; customers
    //   who need Plus-tier behaviour (detect/act on malicious sign-ins,
    //   compromised-password detection) upgrade via the console or by setting
    //   a future `cognito.UserPool` prop.
    // AwsSolutions-SMG4 — Secrets Manager rotation is manual in v1 (docs/SECURITY.md).
    NagSuppressions.addResourceSuppressions(
      userPool,
      [
        {
          id: 'AwsSolutions-COG2',
          reason:
            'MFA is OPTIONAL by design (Design §5.6). Customers can flip to REQUIRED via prop or console; threat protection is FULL_FUNCTION, which provides adaptive-MFA coverage.',
        },
        {
          id: 'AwsSolutions-COG8',
          reason:
            'Cognito Plus tier is a paid add-on. The pattern ships on the default tier with FULL_FUNCTION threat protection; customers opt into Plus tier in their own accounts if required.',
        },
      ],
      true,
    );

    // Suppress CDK-managed Custom::UserPoolClientSecret lambda. CDK auto-creates
    // this helper to read the Cognito client secret — it's framework-internal,
    // not customer-facing, and carries AWSLambdaBasicExecutionRole + an older
    // runtime tied to the CDK version.
    NagSuppressions.addStackSuppressions(this, [
      {
        id: 'AwsSolutions-IAM4',
        reason:
          'CDK auto-generated Custom::UserPoolClientSecret helper attaches AWSLambdaBasicExecutionRole. Framework-internal; not customer-facing.',
        appliesTo: [
          'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
        ],
      },
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'CDK auto-generated Custom::UserPoolClientSecret helper uses narrow cognito-idp permissions on the specific pool; the log-stream wildcard pattern is the same as elsewhere.',
      },
      {
        id: 'AwsSolutions-L1',
        reason:
          'CDK auto-generated Custom::UserPoolClientSecret helper runtime is controlled by the aws-cdk-lib version, not this pattern.',
      },
    ]);
    NagSuppressions.addResourceSuppressions(
      serviceTokenSecret,
      [
        {
          id: 'AwsSolutions-SMG4',
          reason:
            'Service-token HMAC rotation is manual in v1 (see docs/SECURITY.md). The secret is machine-generated and tagged rotate=manual for operators.',
        },
      ],
      true,
    );
    NagSuppressions.addResourceSuppressions(
      cognitoClientSecret,
      [
        {
          id: 'AwsSolutions-SMG4',
          reason:
            'Cognito app-client secret is regenerated by recreating the app client, not via Secrets Manager rotation. Documented in docs/SECURITY.md.',
        },
      ],
      true,
    );

    // ---- Stack outputs ----
    new CfnOutput(this, 'UserPoolId', {
      value: userPool.userPoolId,
      exportName: 'AgenticStreamingPattern-Identity-UserPoolId',
      description: 'Cognito User Pool ID',
    });
    new CfnOutput(this, 'UserPoolClientId', {
      value: userPoolClient.userPoolClientId,
      exportName: 'AgenticStreamingPattern-Identity-UserPoolClientId',
      description: 'Cognito User Pool Client ID (BFF)',
    });
    new CfnOutput(this, 'CognitoDomain', {
      value: userPoolDomain.baseUrl(),
      exportName: 'AgenticStreamingPattern-Identity-CognitoDomain',
      description: 'Cognito Hosted UI base URL',
    });
    new CfnOutput(this, 'ServiceTokenSecretArn', {
      value: serviceTokenSecret.secretArn,
      exportName: 'AgenticStreamingPattern-Identity-ServiceTokenSecretArn',
      description: 'ARN of the BFF-to-agent HMAC secret',
    });
    new CfnOutput(this, 'CognitoClientSecretArn', {
      value: cognitoClientSecret.secretArn,
      exportName: 'AgenticStreamingPattern-Identity-CognitoClientSecretArn',
      description: 'ARN of the mirrored Cognito app-client secret',
    });

    Tags.of(this).add('app', 'AgenticStreamingPattern');
    Tags.of(this).add('stack', 'Identity');
  }
}
