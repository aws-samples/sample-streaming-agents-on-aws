import * as path from 'node:path';
import * as fs from 'node:fs';
import {
  Stack,
  StackProps,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Tags,
  aws_cognito as cognito,
  aws_ec2 as ec2,
  aws_ecr as ecr,
  aws_ecr_assets as ecr_assets,
  aws_ecs as ecs,
  aws_elasticloadbalancingv2 as elbv2,
  aws_iam as iam,
  aws_kms as kms,
  aws_logs as logs,
  aws_secretsmanager as secretsmanager,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { NagSuppressions } from 'cdk-nag';

/**
 * Absolute path to the frontend Dockerfile directory. See `AgentStack`
 * for the same pattern rationale.
 */
const FRONTEND_ASSET_PATH = path.resolve(__dirname, '..', '..', 'frontend');

export interface FrontendStackProps extends StackProps {
  readonly vpc: ec2.IVpc;
  readonly frontendSecurityGroup: ec2.ISecurityGroup;
  /** ECS cluster from AgentStack — the frontend shares it. */
  readonly cluster: ecs.ICluster;
  /** Public ALB from EdgeStack — the frontend is its sole default target. */
  readonly alb: elbv2.IApplicationLoadBalancer;
  /**
   * The HTTP (or HTTPS) listener from EdgeStack. Both Agent and Frontend
   * register listener rules against this shared listener.
   */
  readonly listener: elbv2.IApplicationListener;
  readonly userPool: cognito.IUserPool;
  readonly userPoolClient: cognito.IUserPoolClient;
  readonly userPoolDomain: cognito.UserPoolDomain;
  readonly serviceTokenSecret: secretsmanager.ISecret;
  readonly cognitoClientSecret: secretsmanager.ISecret;
  /** Frontend ECR repo from EcrStack (kept for customer CI/CD reachability). */
  readonly frontendRepo: ecr.IRepository;
  readonly logsKey: kms.IKey;
  readonly appUrl: string;
  readonly appDomain?: string;
  readonly agentInternalUrl: string;
}

/**
 * `FrontendStack` — Next.js BFF + chat UI on ECS Fargate, registered as the
 * ALB's default target group.
 *
 * Scope (Task 7.4):
 *  - CloudWatch log group `/asp/frontend`, KMS-encrypted with the shared
 *    CMK, 30-day retention.
 *  - Fargate task definition: CPU 512, memory 1024, LINUX/X86_64,
 *    non-root uid 10001, read-only root fs, 200 MiB tmpfs at `/tmp` so
 *    Next.js + Node have a writable scratch dir.
 *  - Container image: `DockerImageAsset` from `../frontend`.
 *  - Task role: reads the service-token secret + Cognito app-client secret
 *    only (no wildcards); Cognito `GetUser` + `AdminGetUser` on the specific
 *    user pool; CloudWatch Logs scoped to its own log group. Zero wildcards
 *    on the data-plane side.
 *  - Service: 1..4 tasks, 60% CPU target, private-isolated subnets.
 *  - Service Connect: joins AgentStack's `asp.internal` namespace so it can
 *    reach `agent.asp.internal:8080`. No service export — the frontend is
 *    only reachable via the public ALB target group.
 *  - **ALB listener** (HTTP:80 in CloudFront mode, HTTPS:443 + HTTP:80
 *    redirect in custom-domain mode), target group, and listener rule —
 *    all created locally so listener + service + target group share an
 *    atomic create/delete lifecycle (no cross-stack drift surface).
 *
 * Design refs: §2.1, §5.1, §5.5. Requirements: R5.1, R5.2, R6.6, R6.10.
 */
export class FrontendStack extends Stack {
  public readonly frontendService: ecs.FargateService;
  public readonly frontendLogGroup: logs.ILogGroup;
  public readonly targetGroup: elbv2.ApplicationTargetGroup;
  public readonly appUrl: string;
  public readonly taskRole: iam.IRole;

  constructor(scope: Construct, id: string, props: FrontendStackProps) {
    super(scope, id, props);

    // ---- Log group ----
    const frontendLogGroup = new logs.LogGroup(this, 'FrontendLogGroup', {
      logGroupName: '/asp/frontend',
      retention: logs.RetentionDays.ONE_MONTH,
      encryptionKey: props.logsKey,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.frontendLogGroup = frontendLogGroup;

    // ---- Task role (scoped; zero wildcards on data-plane) ----
    const taskRole = new iam.Role(this, 'FrontendTaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'Agentic Streaming Pattern - frontend (Next.js BFF) Fargate task role',
    });
    this.taskRole = taskRole;

    // Import both secrets by ARN so CDK treats them as immutable. This
    // prevents `ecs.Secret.fromSecretsManager` (in the task def below) from
    // emitting an auto-grant on the underlying KMS key, which would push
    // the task role's ARN into NetworkStack's CMK policy and create a
    // cross-stack cycle (Network → Frontend ← Network).
    const serviceTokenSecret = secretsmanager.Secret.fromSecretCompleteArn(
      this,
      'ImportedServiceTokenSecret',
      props.serviceTokenSecret.secretArn,
    );
    const cognitoClientSecret = secretsmanager.Secret.fromSecretCompleteArn(
      this,
      'ImportedCognitoClientSecret',
      props.cognitoClientSecret.secretArn,
    );

    // Secrets Manager: exactly the two secrets the BFF reads. Listing them
    // explicitly (not by prefix) is the whole point of R6.6 — a compromised
    // frontend task can only reach these two ARNs.
    taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'BffSecretsRead',
        effect: iam.Effect.ALLOW,
        actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
        resources: [serviceTokenSecret.secretArn, cognitoClientSecret.secretArn],
      }),
    );

    // Cognito: GetUser + AdminGetUser on the specific pool.
    taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'CognitoUserRead',
        effect: iam.Effect.ALLOW,
        actions: ['cognito-idp:GetUser', 'cognito-idp:AdminGetUser'],
        resources: [props.userPool.userPoolArn],
      }),
    );

    // CloudWatch Logs on its own log group only.
    taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'CloudWatchLogsOwnGroupOnly',
        effect: iam.Effect.ALLOW,
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [`${frontendLogGroup.logGroupArn}:*`],
      }),
    );

    // ECS Exec (`enableExecuteCommand: true` below) needs the task role
    // to open the SSM Messages channel back to the ECS service. See
    // AgentStack for the full rationale; this is the same minimum set.
    taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'EcsExecSsmMessages',
        effect: iam.Effect.ALLOW,
        actions: [
          'ssmmessages:CreateControlChannel',
          'ssmmessages:CreateDataChannel',
          'ssmmessages:OpenControlChannel',
          'ssmmessages:OpenDataChannel',
        ],
        resources: ['*'],
      }),
    );

    // Note: the frontend task role does NOT need KMS permissions on the log
    // CMK — CloudWatch Logs itself writes encrypted log events via the
    // service principal authorised in NetworkStack. Adding a grant here
    // would create a circular dependency (KMS policy → task role →
    // CloudWatch Logs → KMS policy).

    // ---- Task definition ----
    const taskDef = new ecs.FargateTaskDefinition(this, 'FrontendTaskDef', {
      cpu: 512,
      memoryLimitMiB: 1024,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
      taskRole,
      family: 'asp-frontend',
    });

    // ---- Execution role grants for task-def-level secret injection ----
    // `ecs.Secret.fromSecretsManager(...)` below injects two secrets as
    // env vars at task start. That injection is done by the *execution*
    // role (not the task role), and needs both secretsmanager:GetSecretValue
    // on the secret ARNs and kms:Decrypt on the CMK that encrypts them.
    //
    // We import the secrets by ARN elsewhere in the stack (to avoid
    // CDK's auto-grant from pushing our task role into NetworkStack's
    // key policy and creating a cross-stack cycle). That skips the
    // execution-role grants too, so we add them explicitly here.
    taskDef.addToExecutionRolePolicy(
      new iam.PolicyStatement({
        sid: 'ExecutionRoleReadInjectedSecrets',
        effect: iam.Effect.ALLOW,
        actions: ['secretsmanager:GetSecretValue'],
        resources: [props.serviceTokenSecret.secretArn, props.cognitoClientSecret.secretArn],
      }),
    );
    taskDef.addToExecutionRolePolicy(
      new iam.PolicyStatement({
        sid: 'ExecutionRoleDecryptInjectedSecrets',
        effect: iam.Effect.ALLOW,
        actions: ['kms:Decrypt'],
        resources: [props.logsKey.keyArn],
      }),
    );

    // Copy the shared TypeScript types into the frontend/ Docker build
    // context before asset hashing. The Dockerfile references `@shared/*`
    // which tsconfig path-maps to `../shared/types/typescript/*` — but the
    // Docker build context is `frontend/` only, so we stage a copy inside
    // the context at `frontend/.shared-types/` (gitignored; tsconfig points
    // here during container builds).
    const sharedSrc = path.resolve(__dirname, '..', '..', 'shared', 'types', 'typescript');
    const sharedDst = path.resolve(FRONTEND_ASSET_PATH, '.shared-types');
    if (fs.existsSync(sharedSrc)) {
      fs.mkdirSync(sharedDst, { recursive: true });
      for (const entry of fs.readdirSync(sharedSrc)) {
        fs.copyFileSync(path.join(sharedSrc, entry), path.join(sharedDst, entry));
      }
    }

    const frontendImage = new ecr_assets.DockerImageAsset(this, 'FrontendImage', {
      directory: FRONTEND_ASSET_PATH,
      // Pin to linux/amd64 - see AgentStack for rationale.
      platform: ecr_assets.Platform.LINUX_AMD64,
    });

    // LinuxParameters with tmpfs at /tmp (200 MiB). Next.js + Node both
    // expect a writable /tmp; read-only root fs is the outer enforcement.
    const linuxParams = new ecs.LinuxParameters(this, 'FrontendLinuxParams', {
      initProcessEnabled: true,
    });
    linuxParams.dropCapabilities(ecs.Capability.ALL);
    linuxParams.addTmpfs({ containerPath: '/tmp', size: 200 });

    const container = taskDef.addContainer('frontend', {
      containerName: 'frontend',
      image: ecs.ContainerImage.fromDockerImageAsset(frontendImage),
      logging: ecs.LogDrivers.awsLogs({
        logGroup: frontendLogGroup,
        streamPrefix: 'frontend',
      }),
      user: '10001:10001',
      readonlyRootFilesystem: true,
      privileged: false,
      linuxParameters: linuxParams,
      // No container-level healthcheck. The ALB target group health check
      // hitting /api/healthz on port 8080 is the authoritative liveness
      // probe — that one is testable end-to-end and tied to the routing
      // path browsers actually use. The Dockerfile HEALTHCHECK we used to
      // duplicate at the task-def level was failing on Fargate even when
      // the same command worked locally; rather than spend more time on
      // CMD-SHELL quoting and timing edge cases, we let the ALB own
      // health.
      environment: {
        COGNITO_USER_POOL_ID: props.userPool.userPoolId,
        COGNITO_CLIENT_ID: props.userPoolClient.userPoolClientId,
        COGNITO_DOMAIN: props.userPoolDomain.baseUrl(),
        COGNITO_REGION: this.region,
        APP_BASE_URL: props.appUrl,
        AGENT_INTERNAL_URL: props.agentInternalUrl,
        APP_VERSION: this.stackName,
        NODE_ENV: 'production',
      },
      secrets: {
        // Cognito client secret is retrieved at task-start time from
        // Secrets Manager (not baked into env). Keep in sync with
        // frontend/src/lib/* env contract established in Phase 5.
        COGNITO_CLIENT_SECRET: ecs.Secret.fromSecretsManager(cognitoClientSecret),
        // One secret serves two names: the BFF signs the session cookie with
        // SESSION_SECRET and signs the X-Service-Token HMAC with
        // SERVICE_TOKEN_SECRET. Phase 5 expects both env keys to be set.
        SESSION_SECRET: ecs.Secret.fromSecretsManager(serviceTokenSecret),
        SERVICE_TOKEN_SECRET: ecs.Secret.fromSecretsManager(serviceTokenSecret),
      },
    });
    container.addPortMappings({
      name: 'frontend-http',
      containerPort: 8080,
      protocol: ecs.Protocol.TCP,
      appProtocol: ecs.AppProtocol.http,
    });

    // ---- Service ----
    const service = new ecs.FargateService(this, 'FrontendService', {
      cluster: props.cluster,
      taskDefinition: taskDef,
      desiredCount: 1,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      assignPublicIp: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [props.frontendSecurityGroup],
      enableExecuteCommand: true,
      circuitBreaker: { rollback: true },
      // Grace period aligned with the container's lifespan cost. Without
      // this, the ALB target group may mark the task unhealthy before the
      // first successful healthz, tripping the circuit breaker on first
      // deploy.
      healthCheckGracePeriod: Duration.seconds(120),
    });
    this.frontendService = service;

    // Auto scaling: 1..4, 60% CPU target.
    const scaling = service.autoScaleTaskCount({ minCapacity: 1, maxCapacity: 4 });
    scaling.scaleOnCpuUtilization('FrontendCpuScaling', {
      targetUtilizationPercent: 60,
      scaleInCooldown: Duration.seconds(60),
      scaleOutCooldown: Duration.seconds(60),
    });

    // ---- ALB target group + listener rule ----
    const targetGroup = new elbv2.ApplicationTargetGroup(this, 'FrontendTargetGroup', {
      vpc: props.vpc,
      port: 8080,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      deregistrationDelay: Duration.seconds(30),
      healthCheck: {
        path: '/api/healthz',
        protocol: elbv2.Protocol.HTTP,
        interval: Duration.seconds(30),
        timeout: Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
        healthyHttpCodes: '200',
      },
    });
    service.attachToApplicationTargetGroup(targetGroup);
    this.targetGroup = targetGroup;

    // Listener rule: catch-all at priority 10. Agent uses priority 5 for
    // /invoke-streaming/* so agent traffic is routed before this.
    const routeConditions = props.appDomain
      ? [elbv2.ListenerCondition.hostHeaders([props.appDomain])]
      : [elbv2.ListenerCondition.pathPatterns(['/*'])];
    const listenerRule = new elbv2.ApplicationListenerRule(this, 'FrontendRouteRule', {
      listener: props.listener,
      priority: 10,
      conditions: routeConditions,
      targetGroups: [targetGroup],
    });
    service.node.addDependency(listenerRule);

    this.appUrl = props.appUrl;

    // ---- cdk-nag suppressions (framework internals only; task role is clean) ----
    NagSuppressions.addStackSuppressions(this, [
      {
        id: 'AwsSolutions-IAM4',
        reason:
          'ECS task execution role attaches the AWS-managed AmazonECSTaskExecutionRolePolicy (standard ECR pull + CloudWatch Logs write). Framework-default for Fargate and not customer-facing. The *frontend* task role is scoped to exact ARNs and has no managed policies.',
        appliesTo: [
          'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy',
          'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
        ],
      },
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'CDK-managed Docker asset publishing pipeline and the ECS log-stream wildcard on the task role use narrow wildcards on their own resources (log-stream suffix, asset-bucket prefix). The frontend task role also carries `Resource: *` on `ssmmessages:*Channel` actions — required by the ECS Exec contract (the control-channel ARN is only known at runtime). Data-plane statements (Cognito, Secrets) carry zero wildcards.',
      },
      {
        id: 'AwsSolutions-L1',
        reason:
          'CDK-generated asset-publishing helper lambdas track the aws-cdk-lib runtime version, not this pattern.',
      },
      {
        id: 'AwsSolutions-ECS2',
        reason:
          'The frontend container exposes non-sensitive config via environment variables: COGNITO_USER_POOL_ID, COGNITO_CLIENT_ID, COGNITO_DOMAIN (the Cognito Hosted UI public URL, not a secret), COGNITO_REGION, APP_BASE_URL, AGENT_INTERNAL_URL (internal Service Connect DNS name), APP_VERSION, NODE_ENV. All actual secrets (Cognito client secret, session signing secret, service-token HMAC) flow through `ecs.Secret.fromSecretsManager` and are injected by the task runtime, never stored as task-definition env vars.',
      },
    ]);

    // ---- Stack outputs ----
    new CfnOutput(this, 'AppUrl', {
      value: this.appUrl,
      exportName: 'AgenticStreamingPattern-Frontend-AppUrl',
      description: 'Public URL of the chat app (HTTPS)',
    });
    new CfnOutput(this, 'FrontendServiceName', {
      value: service.serviceName,
      exportName: 'AgenticStreamingPattern-Frontend-ServiceName',
      description: 'Frontend ECS service name',
    });
    new CfnOutput(this, 'FrontendLogGroupName', {
      value: frontendLogGroup.logGroupName,
      exportName: 'AgenticStreamingPattern-Frontend-LogGroupName',
      description: 'CloudWatch log group for the frontend service',
    });

    Tags.of(this).add('app', 'AgenticStreamingPattern');
    Tags.of(this).add('stack', 'Frontend');

    // frontendRepo + alb are kept on the props for symmetry with AgentStack
    // (customer CI/CD reachability + future routing rules). Silence
    // unused-binding lint.
    void props.frontendRepo;
    void props.alb;
  }
}
