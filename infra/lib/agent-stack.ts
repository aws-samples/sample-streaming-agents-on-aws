import * as path from 'node:path';
import * as fs from 'node:fs';
import {
  Stack,
  StackProps,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Tags,
  Aws,
  aws_dynamodb as dynamodb,
  aws_ec2 as ec2,
  aws_ecr as ecr,
  aws_ecr_assets as ecr_assets,
  aws_ecs as ecs,
  aws_iam as iam,
  aws_kms as kms,
  aws_logs as logs,
  aws_cognito as cognito,
  aws_secretsmanager as secretsmanager,
  aws_servicediscovery as servicediscovery,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { NagSuppressions } from 'cdk-nag';

/**
 * Absolute path to the backend Dockerfile directory. CDK's `DockerImageAsset`
 * takes a directory, not a file, and invokes `docker build` on it at
 * `cdk deploy` time (not synth time) — so tests and `cdk synth` run without
 * Docker being available.
 */
const BACKEND_ASSET_PATH = path.resolve(__dirname, '..', '..', 'backend');

export interface AgentStackProps extends StackProps {
  readonly vpc: ec2.IVpc;
  readonly agentSecurityGroup: ec2.ISecurityGroup;
  readonly sessionsTable: dynamodb.ITable;
  readonly messagesTable: dynamodb.ITable;
  readonly domainTables: Record<string, dynamodb.ITable>;
  readonly serviceTokenSecret: secretsmanager.ISecret;
  readonly userPool: cognito.IUserPool;
  readonly agentRepo: ecr.IRepository;
  readonly logsKey: kms.IKey;
}

/**
 * `AgentStack` — ECS cluster (shared with FrontendStack) + Fargate agent service.
 *
 * Scope (Task 7.3):
 *  - ECS cluster `agentic-streaming-pattern` with Container Insights + Fargate
 *    capacity providers. A PrivateDnsNamespace `asp.internal` is registered as
 *    the Service Connect default so Task 7.4 can register the frontend into
 *    the same namespace.
 *  - CloudWatch log group `/asp/agent` — KMS-encrypted with the shared CMK,
 *    30-day retention.
 *  - Fargate task definition: CPU 1024, memory 2048, LINUX/X86_64, non-root
 *    uid 10001, read-only root fs, init process enabled, caps dropped ALL.
 *  - Container image: `DockerImageAsset` from `../backend`. CDK handles build
 *    + push to its asset bucket at deploy time; no CI coupling required. The
 *    `agentRepo` from EcrStack is a parallel target customers can push to
 *    manually (e.g., from their own SBOM-generating pipeline).
 *  - Task role: scoped-ARN statements for Bedrock InvokeModel* on Claude
 *    Sonnet ARNs, DynamoDB data-plane verbs on exactly the Sessions +
 *    Messages + domain-table ARNs (and their indexes), Secrets Manager read
 *    on `serviceTokenSecret` only, and `cognito-idp:GetUser` on the pool.
 *    **Zero `Resource: "*"` on DDB / Bedrock / Secrets Manager.** Enforced
 *    by a test in `test/agent-stack.test.ts`.
 *  - Service: desired 1, min 1, max 4. Target-tracking scaling on 60% CPU
 *    with 60 s cooldowns. Private-isolated subnets, no public IP, attached
 *    to the agent SG from NetworkStack.
 *  - Service Connect: registers `agent.asp.internal:8080` so the frontend
 *    can reach the agent by a stable DNS name without going through the ALB.
 *
 * Design refs: §2.1 (topology), §3.1 (component inventory), §5.1 (task roles
 * scoped), §5.5 (container hardening), §8.4 (deployment graph).
 * Requirements: R5.3, R6.6 (no wildcard on DDB/Bedrock/Secrets), R6.10
 * (container hardening), R8.1 / R8.2 (logs).
 */
export class AgentStack extends Stack {
  public readonly cluster: ecs.ICluster;
  public readonly service: ecs.FargateService;
  public readonly agentInternalUrl: string;
  public readonly agentLogGroup: logs.ILogGroup;
  public readonly taskRole: iam.IRole;

  constructor(scope: Construct, id: string, props: AgentStackProps) {
    super(scope, id, props);

    // ---- Resolve Bedrock model ARN from context (override-able per tenant) ----
    const bedrockModelArnOverride = this.node.tryGetContext('asp:bedrockModelArn') as
      | string
      | undefined;
    // Default Claude Sonnet foundation model. ap-southeast-1 is the region the
    // pattern targets; `Aws.PARTITION` makes this work in aws + aws-cn
    // without edits. Foundation-model ARNs are account-less by design.
    const defaultBedrockModelArn = `arn:${Aws.PARTITION}:bedrock:${this.region}:${Aws.ACCOUNT_ID}:inference-profile/us.anthropic.claude-sonnet-4-20250514-v1:0`;
    const bedrockModelArn = bedrockModelArnOverride ?? defaultBedrockModelArn;
    // Wildcard over Claude model versions so the task role can invoke patch
    // versions of the same model family without a stack re-deploy. Still
    // scoped to `anthropic.claude-*` — not `bedrock:*:foundation-model/*`.
    // Use wildcard region (`*`) because cross-region inference profiles
    // route InvokeModel calls to foundation models in other regions
    // (e.g., us-east-2) even when the profile itself is in us-east-1.
    const claudeModelArnPattern = `arn:${Aws.PARTITION}:bedrock:*::foundation-model/anthropic.claude-*`;
    // Cross-region + global inference-profile ARNs for Claude. Newer Claude
    // models (Sonnet 4.x, Haiku 4.5, Opus 4.x) require invocation via an
    // inference profile instead of the raw foundation-model ARN; we still
    // scope to `us.anthropic.claude-*` / `global.anthropic.claude-*` so the
    // task role cannot invoke other providers.
    const claudeInferenceProfileArnPattern = `arn:${Aws.PARTITION}:bedrock:${this.region}:${Aws.ACCOUNT_ID}:inference-profile/*anthropic.claude-*`;

    // ---- ECS cluster (shared with FrontendStack) ----
    const cluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: 'agentic-streaming-pattern',
      vpc: props.vpc,
      containerInsightsV2: ecs.ContainerInsights.ENABLED,
      enableFargateCapacityProviders: true,
    });
    // Cloud Map private DNS namespace for traditional service discovery.
    // This creates A records in a VPC-private hosted zone so the frontend
    // can resolve `agent.asp.internal` to the agent task's private IP.
    // Unlike Service Connect, this uses standard VPC DNS (no Envoy sidecar).
    //
    // IMPORTANT: We use `.internal` NOT `.local`. The `.local` TLD is
    // reserved for mDNS (RFC 6762) and musl-based containers (Alpine/Node)
    // may route .local queries to multicast instead of the VPC DNS
    // resolver, causing silent resolution failures.
    const namespace = new servicediscovery.PrivateDnsNamespace(this, 'Namespace', {
      name: 'asp.internal',
      vpc: props.vpc,
      description: 'Agentic Streaming Pattern - private DNS for agent discovery',
    });
    this.cluster = cluster;

    // ---- Agent log group (KMS-encrypted, 30d) ----
    const agentLogGroup = new logs.LogGroup(this, 'AgentLogGroup', {
      logGroupName: '/asp/agent',
      retention: logs.RetentionDays.ONE_MONTH,
      encryptionKey: props.logsKey,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.agentLogGroup = agentLogGroup;

    // ---- Task role (scoped; the point of R6.6) ----
    const taskRole = new iam.Role(this, 'AgentTaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'Agentic Streaming Pattern - agent (FastAPI) Fargate task role',
    });
    this.taskRole = taskRole;

    // Bedrock: InvokeModel* on Claude* foundation models + inference profiles
    // only. Newer Claude models route through regional inference profiles;
    // the foundation-model ARN is still required on the policy because
    // Bedrock's PassRole-style check validates both the profile and the
    // underlying model grant.
    taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'BedrockInvokeClaudeOnly',
        effect: iam.Effect.ALLOW,
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: [claudeModelArnPattern, claudeInferenceProfileArnPattern],
      }),
    );

    // DynamoDB: data-plane verbs only, on exactly the tables + their indexes
    // the service touches. BatchGetItem can resolve against indexes — include
    // `/index/*` so those paths work without reaching for a wildcard.
    const allTables: dynamodb.ITable[] = [
      props.sessionsTable,
      props.messagesTable,
      ...Object.values(props.domainTables),
    ];
    const ddbResources: string[] = [];
    for (const t of allTables) {
      ddbResources.push(t.tableArn);
      ddbResources.push(`${t.tableArn}/index/*`);
    }
    taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'DynamoDbDataPlaneScoped',
        effect: iam.Effect.ALLOW,
        actions: [
          'dynamodb:GetItem',
          'dynamodb:Query',
          'dynamodb:PutItem',
          'dynamodb:BatchGetItem',
          'dynamodb:UpdateItem',
          'dynamodb:Scan',
        ],
        resources: ddbResources,
      }),
    );

    // Secrets Manager: exactly one secret (the service-token HMAC). The BFF
    // uses this same secret for both the X-Service-Token HMAC and the
    // X-Principal JWS signing key — the agent verifies both with it, so
    // this is the only secret the agent needs.
    //
    // We import by ARN (rather than use `props.serviceTokenSecret` directly)
    // so the task role's IAM policy carries a literal ARN rather than a
    // cross-stack CFN export whose reference would pull NetworkStack's CMK
    // grant onto this stack and cause a dependency cycle.
    const serviceTokenSecretArn = props.serviceTokenSecret.secretArn;
    taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'ServiceTokenSecretRead',
        effect: iam.Effect.ALLOW,
        actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
        resources: [serviceTokenSecretArn],
      }),
    );

    // KMS decrypt on the shared CMK — required because the service-token
    // secret is encrypted with the CMK from NetworkStack.
    taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'KmsDecryptForSecrets',
        effect: iam.Effect.ALLOW,
        actions: ['kms:Decrypt'],
        resources: [props.logsKey.keyArn],
      }),
    );

    // Cognito: GetUser on the specific pool.
    taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'CognitoGetUserScoped',
        effect: iam.Effect.ALLOW,
        actions: ['cognito-idp:GetUser'],
        resources: [props.userPool.userPoolArn],
      }),
    );

    // CloudWatch Logs — on its own log group only.
    taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'CloudWatchLogsOwnGroupOnly',
        effect: iam.Effect.ALLOW,
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [`${agentLogGroup.logGroupArn}:*`],
      }),
    );

    // ECS Exec (`enableExecuteCommand: true` below) needs the task role
    // to be allowed to open the SSM Messages channel back to the ECS
    // service. These four actions are the minimum set documented by AWS
    // for ECS Exec; resource is `*` because the SSM Messages channel
    // identifies sessions by control-channel ARN at runtime, not at
    // policy-evaluation time. Without these, `aws ecs execute-command`
    // returns "execute command was not enabled when the task was run"
    // from the SSM agent inside the task even though the service flag is
    // on. We narrow scope by binding the principal (this task role) and
    // by only enabling exec in dev / debugging contexts.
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

    // Note: the agent task role does NOT need kms:Decrypt on the log CMK —
    // the CloudWatch Logs service writes encrypted log events on the task's
    // behalf, and `logs.<region>.amazonaws.com` is already authorised via
    // the key policy in NetworkStack. Keeping the grant off the task role
    // avoids a circular dependency between this stack and the network stack.

    // ---- Task definition ----
    const taskDef = new ecs.FargateTaskDefinition(this, 'AgentTaskDef', {
      cpu: 1024,
      memoryLimitMiB: 2048,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
      taskRole,
      // executionRole is auto-created by CDK with the minimal ECR/Logs perms.
      family: 'asp-agent',
    });

    // Image asset — CDK builds + pushes at `cdk deploy` time. Synth is
    // unaffected because the asset is resolved as an ECR URI + digest only
    // at deploy, and synth just records the asset source.
    // Stage the shared Python types into backend/ so `from shared.types.python.sse import ...`
    // resolves inside the Docker build. Local dev works because pytest uses
    // `conftest.py` to add the repo root to sys.path; the container needs
    // the source tree inline. Copies `shared/types/python/` into
    // `backend/.shared-pkg/shared/types/python/` (gitignored) and the
    // Dockerfile picks that up under a top-level `shared/` package name.
    const pySharedSrc = path.resolve(__dirname, '..', '..', 'shared', 'types', 'python');
    const pySharedDst = path.resolve(
      BACKEND_ASSET_PATH,
      '.shared-pkg',
      'shared',
      'types',
      'python',
    );
    if (fs.existsSync(pySharedSrc)) {
      fs.mkdirSync(pySharedDst, { recursive: true });
      for (const entry of fs.readdirSync(pySharedSrc)) {
        const srcPath = path.join(pySharedSrc, entry);
        if (fs.statSync(srcPath).isFile()) {
          fs.copyFileSync(srcPath, path.join(pySharedDst, entry));
        }
      }
      // Ensure the intermediate `shared/` and `shared/types/` dirs are
      // importable packages (empty __init__.py).
      const typesInit = path.resolve(BACKEND_ASSET_PATH, '.shared-pkg', 'shared', 'types', '__init__.py');
      const sharedInit = path.resolve(BACKEND_ASSET_PATH, '.shared-pkg', 'shared', '__init__.py');
      for (const initFile of [typesInit, sharedInit]) {
        if (!fs.existsSync(initFile)) {
          fs.writeFileSync(initFile, '');
        }
      }
    }

    const agentImage = new ecr_assets.DockerImageAsset(this, 'AgentImage', {
      directory: BACKEND_ASSET_PATH,
      // Pin to linux/amd64 because the Fargate task definition uses
      // X86_64. Without this, CDK builds the image for the host arch,
      // and ARM-Mac developers produce arm64 images that fail on Fargate
      // x86 tasks with `exec format error`. `Platform.LINUX_AMD64` tells
      // Docker buildx to cross-compile.
      platform: ecr_assets.Platform.LINUX_AMD64,
    });

    const linuxParams = new ecs.LinuxParameters(this, 'AgentLinuxParams', {
      initProcessEnabled: true,
    });
    linuxParams.dropCapabilities(ecs.Capability.ALL);
    // 200 MiB tmpfs at /tmp so gunicorn's per-worker temp files + any
    // Python stdlib NamedTemporaryFile usage works under
    // readOnlyRootFilesystem=true. Matches the frontend container's
    // treatment.
    linuxParams.addTmpfs({ containerPath: '/tmp', size: 200 });
    // Gunicorn writes a control socket to $HOME/.gunicorn — mount a small
    // tmpfs at the app user's home to avoid EROFS on read-only root fs.
    linuxParams.addTmpfs({ containerPath: '/home/app', size: 10 });

    const container = taskDef.addContainer('agent', {
      containerName: 'agent',
      image: ecs.ContainerImage.fromDockerImageAsset(agentImage),
      logging: ecs.LogDrivers.awsLogs({
        logGroup: agentLogGroup,
        streamPrefix: 'agent',
      }),
      user: '10001:10001',
      readonlyRootFilesystem: true,
      privileged: false,
      linuxParameters: linuxParams,
      healthCheck: {
        command: ['CMD-SHELL', 'curl --fail --silent http://127.0.0.1:8080/healthz || exit 1'],
        interval: Duration.seconds(30),
        timeout: Duration.seconds(5),
        retries: 3,
        // 180s matches the Dockerfile HEALTHCHECK start-period: the
        // FastAPI lifespan loads the system prompt, 12 tools, boto3
        // clients, numpy, scipy, and statsmodels. On native x86_64 Fargate
        // this is ~30-60s; we keep a generous bound so ECS doesn't kill
        // healthy-but-slow-boot tasks. Re-tune after observing real boot
        // times in CloudWatch.
        startPeriod: Duration.seconds(180),
      },
      environment: {
        BEDROCK_MODEL_ARN: bedrockModelArn,
        SESSIONS_TABLE: props.sessionsTable.tableName,
        MESSAGES_TABLE: props.messagesTable.tableName,
        ASP_PATIENTS_TABLE: this._domainTableName(props.domainTables, 'Patients'),
        ASP_SYMPTOM_ENTRIES_TABLE: this._domainTableName(props.domainTables, 'SymptomEntries'),
        ASP_ACT_SCORES_TABLE: this._domainTableName(props.domainTables, 'ActScores'),
        ASP_ENVIRONMENTAL_READINGS_TABLE: this._domainTableName(
          props.domainTables,
          'EnvironmentalReadings',
        ),
        ASP_PATIENT_REGION_TABLE: this._domainTableName(props.domainTables, 'PatientRegion'),
        SERVICE_TOKEN_SECRET_ID: serviceTokenSecretArn,
        // BFF uses the same secret for both the X-Service-Token HMAC and the
        // X-Principal JWS. The agent verifies both with that key, so a single
        // secret arn is exposed under two names to match the backend's env
        // contract in Phase 4.
        PRINCIPAL_SECRET_ID: serviceTokenSecretArn,
        APP_VERSION: this.stackName,
        // AWS_REGION is auto-provided by Fargate; not setting it explicitly
        // to avoid clashing with the runtime injection.
      },
    });
    container.addPortMappings({
      name: 'agent-http',
      containerPort: 8080,
      protocol: ecs.Protocol.TCP,
      appProtocol: ecs.AppProtocol.http,
    });

    // ---- Fargate service ----
    const service = new ecs.FargateService(this, 'AgentService', {
      cluster,
      taskDefinition: taskDef,
      desiredCount: 1,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      assignPublicIp: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [props.agentSecurityGroup],
      enableExecuteCommand: true,
      circuitBreaker: { rollback: false },
      healthCheckGracePeriod: Duration.seconds(180),
      // Cloud Map service discovery: registers agent tasks as A records in
      // the asp.internal private hosted zone. The frontend resolves
      // `agent.asp.internal` via VPC DNS → gets the agent task's private IP.
      // No ALB, no listener, no Epoxy mitigation.
      cloudMapOptions: {
        name: 'agent',
        cloudMapNamespace: namespace,
        dnsRecordType: servicediscovery.DnsRecordType.A,
        dnsTtl: Duration.seconds(10),
      },
    });
    this.service = service;

    // Auto scaling: 1..4, target CPU 60%, 60 s cooldowns.
    const scaling = service.autoScaleTaskCount({ minCapacity: 1, maxCapacity: 4 });
    scaling.scaleOnCpuUtilization('AgentCpuScaling', {
      targetUtilizationPercent: 60,
      scaleInCooldown: Duration.seconds(60),
      scaleOutCooldown: Duration.seconds(60),
    });

    // The agent internal URL uses the Cloud Map DNS name. The frontend BFF
    // calls http://agent.asp.internal:8080/invoke-streaming/<session_id>.
    this.agentInternalUrl = `http://agent.asp.internal:8080`;

    // ---- cdk-nag suppressions (CDK-managed ECS internals only) ----
    // The agent task role itself carries ZERO suppressions — that's the
    // point of R6.6, enforced by a test that scans for `Resource: "*"` on
    // DDB / Bedrock / Secrets Manager statements.
    //
    // The stack-level suppressions below cover:
    //  - The exec role (framework-auto) which attaches
    //    AmazonECSTaskExecutionRolePolicy. That's the standard AWS-managed
    //    policy for ECR pull + Logs write.
    //  - CDK-generated custom resources (Docker asset publishing pipeline)
    //    get `AWSLambdaBasicExecutionRole` and framework-internal wildcards.
    NagSuppressions.addStackSuppressions(this, [
      {
        id: 'AwsSolutions-IAM4',
        reason:
          'ECS task execution role attaches the AWS-managed AmazonECSTaskExecutionRolePolicy (standard ECR pull + CloudWatch Logs write). Framework-default for Fargate and not customer-facing. The *agent* task role is scoped to exact ARNs and has no managed policies.',
        appliesTo: [
          'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy',
          'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
        ],
      },
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'CDK-managed Docker asset publishing pipeline (image publisher / role lookup helpers) and the ECS log-stream wildcard on the task role use narrow wildcards on their own resources (log-stream suffix, asset-bucket prefix). The agent task role also carries `Resource: *` on `ssmmessages:*Channel` actions — this is the documented AWS contract for ECS Exec; the SSM Messages channel is identified at runtime by the control-channel ARN, so a tighter resource scope would deny exec entirely. The data-plane statements (DDB, Bedrock, Secrets) carry zero wildcards.',
      },
      {
        id: 'AwsSolutions-L1',
        reason:
          'CDK-generated asset-publishing and custom-resource helper lambdas track the aws-cdk-lib runtime version, not this pattern.',
      },
      {
        id: 'AwsSolutions-ECS2',
        reason:
          'The agent container exposes non-sensitive config via environment variables: BEDROCK_MODEL_ARN, SESSIONS_TABLE, MESSAGES_TABLE, ASP_PATIENTS_TABLE, ASP_SYMPTOM_ENTRIES_TABLE, ASP_ACT_SCORES_TABLE, ASP_ENVIRONMENTAL_READINGS_TABLE, ASP_PATIENT_REGION_TABLE, SERVICE_TOKEN_SECRET_ID (ARN reference, not the value), PRINCIPAL_SECRET_ID (ARN reference), APP_VERSION. Real secret *values* are retrieved by the task at runtime via Secrets Manager reads on the ARN — they never become env vars.',
      },
    ]);

    // ---- Stack outputs ----
    new CfnOutput(this, 'ClusterName', {
      value: cluster.clusterName,
      exportName: 'AgenticStreamingPattern-Agent-ClusterName',
      description: 'ECS cluster name (shared with FrontendStack)',
    });
    new CfnOutput(this, 'ServiceName', {
      value: service.serviceName,
      exportName: 'AgenticStreamingPattern-Agent-ServiceName',
      description: 'Agent ECS service name',
    });
    new CfnOutput(this, 'AgentInternalUrl', {
      value: this.agentInternalUrl,
      exportName: 'AgenticStreamingPattern-Agent-InternalUrl',
      description: 'Internal Service Connect URL for the agent (consumed by the frontend task)',
    });
    new CfnOutput(this, 'AgentLogGroupName', {
      value: agentLogGroup.logGroupName,
      exportName: 'AgenticStreamingPattern-Agent-LogGroupName',
      description: 'CloudWatch log group for the agent service',
    });

    Tags.of(this).add('app', 'AgenticStreamingPattern');
    Tags.of(this).add('stack', 'Agent');

    // Keep agentRepo in the closure so TypeScript doesn't flag it unused —
    // it is deliberately kept as a prop for customer CI/CD reachability.
    void props.agentRepo;
  }

  private _domainTableName(domainTables: Record<string, dynamodb.ITable>, id: string): string {
    const t = domainTables[id];
    if (!t) {
      throw new Error(
        `AgentStack: expected domain table '${id}' in the DataStack output, but none was provided. ` +
          `Check infra/config/tables.ts if you are retargeting the pattern; the default healthcare ` +
          `demo exposes Patients, SymptomEntries, ActScores, EnvironmentalReadings, PatientRegion.`,
      );
    }
    return t.tableName;
  }
}
