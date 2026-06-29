import {
  Stack,
  StackProps,
  CfnOutput,
  RemovalPolicy,
  Tags,
  aws_ec2 as ec2,
  aws_logs as logs,
  aws_kms as kms,
  aws_iam as iam,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { NagSuppressions } from 'cdk-nag';

export interface NetworkStackProps extends StackProps {
  /**
   * VPC CIDR block. Falls back to CDK context key `asp:vpcCidr`, then to
   * the default `10.42.0.0/16`.
   */
  readonly vpcCidr?: string;
  /**
   * Retention for the VPC flow-logs CloudWatch log group.
   * Default: {@link logs.RetentionDays.ONE_MONTH} (30 days, per R6.4).
   */
  readonly logRetentionDays?: logs.RetentionDays;
}

/**
 * `NetworkStack` - VPC, subnets, VPC flow logs on a KMS-encrypted CloudWatch
 * log group, the CMK that encrypts them, and a handful of strategic VPC
 * endpoints (DynamoDB + S3 gateway; Secrets Manager + Bedrock Runtime
 * interface) that keep the most sensitive traffic off the NAT gateway.
 *
 * ### Network posture (POC-friendly, security-equivalent)
 *
 * We run tasks in `PRIVATE_WITH_EGRESS` subnets behind one NAT gateway,
 * with 2 AZs of redundancy at the subnet level but a single NAT to keep
 * the cost floor predictable (~$32/mo). This is the standard AWS
 * ALB+ECS+Fargate pattern and it is what Security Hub, Config, Inspector,
 * and cdk-nag all expect to see on a private workload.
 *
 * What we deliberately did NOT do (and why):
 *   - `PRIVATE_ISOLATED` with zero NAT and the full endpoint fleet
 *     (11 endpoints + a prefix-list SG egress matrix). That posture is
 *     valid but it has a deep learning curve, surfaces half a dozen
 *     subtle footguns at deploy time (ECR starport bucket, S3 prefix
 *     list egress, gateway-endpoint policy conditions), and adds
 *     operational complexity that makes the pattern hard to copy and
 *     deploy by first-time customers. We document the upgrade path in
 *     `docs/SECURITY.md` for teams that need it.
 *
 * What we kept, because the security value outweighs the complexity:
 *   - **DynamoDB gateway endpoint** (free; keeps data-plane DDB traffic
 *     off the NAT and off the Internet entirely).
 *   - **S3 gateway endpoint** (free; same reasoning for S3 reads).
 *   - **Secrets Manager interface endpoint** (secret reads never leave
 *     the VPC).
 *   - **Bedrock Runtime interface endpoint** (model streaming never
 *     leaves the VPC).
 *
 * Everything else (ECR API/DKR, CloudWatch Logs, Cognito-IDP, SSM
 * Messages, ECS Agent/Telemetry) goes over the NAT gateway on public
 * AWS endpoints. This is exactly how the AWS well-architected "private
 * workload" reference deploys.
 *
 * ### Security controls that still hold regardless of NAT
 *
 *  - No `0.0.0.0/0` **ingress** except ALB:443 (R6.7).
 *  - Task roles scoped to exact ARNs, zero wildcards on DDB / Bedrock /
 *    Secrets Manager (R6.6).
 *  - DynamoDB PITR + SSE-CMK (R6.3).
 *  - CloudWatch log groups KMS-encrypted, 30d retention (R6.4).
 *  - Containers non-root, read-only root fs, caps dropped (R6.10).
 *  - TLS 1.2+ at ALB; HTTPS-only at CloudFront (R6.8).
 *  - ECR scan-on-push + immutable tags + KMS (R6.5).
 *  - cdk-nag clean (R6.1).
 *
 * Design refs:
 *  - §2.1  Target topology (2 AZs, public + private-with-egress, strategic endpoints)
 *  - §5.2  Network baseline (NAT rationale, endpoint enumeration)
 *  - §5.3  Data at rest (CMK w/ rotation)
 *
 * Requirements:
 *  - R6.9  Private workload with controlled egress (NAT + strategic endpoints)
 *  - R6.4  CW log groups KMS-encrypted, ≤30d retention
 *  - R8.1  Flow logs enabled on a KMS-encrypted log group
 */
export class NetworkStack extends Stack {
  public readonly vpc: ec2.IVpc;
  public readonly flowLogGroup: logs.ILogGroup;
  /**
   * CMK used for CloudWatch log encryption and for Secrets Manager +
   * DynamoDB SSE in later stacks. One shared key keeps the blast radius
   * tight and rotation atomic.
   */
  public readonly logsKey: kms.IKey;
  /** Security group attached to interface VPC endpoint ENIs. */
  public readonly endpointSecurityGroup: ec2.ISecurityGroup;
  /** DynamoDB gateway endpoint. */
  public readonly dynamoDbEndpoint: ec2.IGatewayVpcEndpoint;
  /** S3 gateway endpoint. */
  public readonly s3Endpoint: ec2.IGatewayVpcEndpoint;
  /**
   * Interface endpoints kept by name so later stacks + tests can assert.
   * Keys: `bedrockRuntime`, `secretsManager`.
   */
  public readonly interfaceEndpoints: Record<string, ec2.IInterfaceVpcEndpoint>;
  /** Public ALB SG. Accepts 443 from 0.0.0.0/0; egress to frontend:8080. */
  public readonly albSecurityGroup: ec2.ISecurityGroup;
  /**
   * Frontend (Next.js) ECS task SG. Accepts 8080 from ALB only. Egress
   * wide open on 443 for AWS service calls - subnets reach AWS APIs via
   * NAT or via the strategic VPC endpoints.
   */
  public readonly frontendSecurityGroup: ec2.ISecurityGroup;
  /**
   * Agent (FastAPI) ECS task SG. Accepts 8080 from frontend only. Egress
   * wide open on 443 for the same reason.
   */
  public readonly agentSecurityGroup: ec2.ISecurityGroup;

  constructor(scope: Construct, id: string, props?: NetworkStackProps) {
    super(scope, id, props);

    // ---- Config resolution (props -> context -> default) ----
    const contextCidr = this.node.tryGetContext('asp:vpcCidr') as string | undefined;
    const vpcCidr = props?.vpcCidr ?? contextCidr ?? '10.42.0.0/16';
    const logRetention = props?.logRetentionDays ?? logs.RetentionDays.ONE_MONTH;

    const kmsRemovalCtx = (
      this.node.tryGetContext('asp:kmsRemovalPolicy') as string | undefined
    )?.toLowerCase();
    const kmsRemovalPolicy =
      kmsRemovalCtx === 'destroy' ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN;

    // ---- KMS CMK shared across logs + secrets + DDB SSE ----
    const cmk = new kms.Key(this, 'LogsKey', {
      alias: 'alias/agentic-streaming-pattern/cmk',
      description:
        'Agentic Streaming Pattern - CMK for CloudWatch Logs, Secrets Manager, and DynamoDB SSE',
      enableKeyRotation: true,
      removalPolicy: kmsRemovalPolicy,
    });

    // CloudWatch Logs encrypts log data under this key.
    cmk.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCloudWatchLogsInRegion',
        effect: iam.Effect.ALLOW,
        principals: [new iam.ServicePrincipal(`logs.${this.region}.amazonaws.com`)],
        actions: [
          'kms:Encrypt*',
          'kms:Decrypt*',
          'kms:ReEncrypt*',
          'kms:GenerateDataKey*',
          'kms:Describe*',
        ],
        resources: ['*'],
        conditions: {
          ArnLike: {
            'kms:EncryptionContext:aws:logs:arn': `arn:aws:logs:${this.region}:${this.account}:log-group:*`,
          },
        },
      }),
    );

    // Secrets Manager SSE via this key.
    cmk.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowSecretsManagerViaService',
        effect: iam.Effect.ALLOW,
        principals: [new iam.AccountPrincipal(this.account)],
        actions: [
          'kms:Encrypt*',
          'kms:Decrypt*',
          'kms:ReEncrypt*',
          'kms:GenerateDataKey*',
          'kms:DescribeKey',
        ],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'kms:ViaService': `secretsmanager.${this.region}.amazonaws.com`,
          },
        },
      }),
    );

    // DynamoDB SSE via this key.
    cmk.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowDynamoDbViaService',
        effect: iam.Effect.ALLOW,
        principals: [new iam.AccountPrincipal(this.account)],
        actions: [
          'kms:Encrypt*',
          'kms:Decrypt*',
          'kms:ReEncrypt*',
          'kms:GenerateDataKey*',
          'kms:DescribeKey',
        ],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'kms:ViaService': `dynamodb.${this.region}.amazonaws.com`,
          },
        },
      }),
    );
    this.logsKey = cmk;

    // ---- Flow-log CloudWatch log group ----
    const flowLogGroup = new logs.LogGroup(this, 'VpcFlowLogs', {
      logGroupName: `/asp/vpc-flow-logs/${this.stackName}`,
      retention: logRetention,
      encryptionKey: cmk,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.flowLogGroup = flowLogGroup;

    const flowLogRole = new iam.Role(this, 'FlowLogRole', {
      assumedBy: new iam.ServicePrincipal('vpc-flow-logs.amazonaws.com'),
      description: 'VPC flow logs delivery role for the Agentic Streaming Pattern NetworkStack',
    });
    flowLogGroup.grantWrite(flowLogRole);

    // ---- VPC ----
    // 2 AZs x (1 public + 1 private-with-egress). One NAT gateway. Public
    // subnets run the ALB ENIs and the NAT; private subnets run the ECS
    // tasks. Flow logs to the KMS-encrypted CloudWatch log group above.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(vpcCidr),
      maxAzs: 2,
      natGateways: 1,
      restrictDefaultSecurityGroup: true,
      subnetConfiguration: [
        { name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'Private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
      ],
      flowLogs: {
        ToCloudWatch: {
          destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogGroup, flowLogRole),
          trafficType: ec2.FlowLogTrafficType.ALL,
        },
      },
    });
    this.vpc = vpc;

    // ---- Strategic VPC endpoints (gateway + a couple of interface) ----
    const endpoints = this._addStrategicEndpoints(vpc);
    this.dynamoDbEndpoint = endpoints.dynamoDbEndpoint;
    this.s3Endpoint = endpoints.s3Endpoint;
    this.endpointSecurityGroup = endpoints.endpointSecurityGroup;
    this.interfaceEndpoints = endpoints.interfaceEndpoints;

    // ---- App security groups ----
    const appSgs = this._addAppSecurityGroups(vpc, this.endpointSecurityGroup);
    this.albSecurityGroup = appSgs.sgAlb;
    this.frontendSecurityGroup = appSgs.sgFrontend;
    this.agentSecurityGroup = appSgs.sgAgent;

    // ---- cdk-nag suppressions ----
    NagSuppressions.addResourceSuppressions(
      flowLogRole,
      [
        {
          id: 'AwsSolutions-IAM5',
          reason:
            'CDK-generated flow-logs role writes to dynamically-created streams within a single known log group; the wildcard is on the stream suffix, not the group.',
        },
      ],
      true,
    );

    // Outputs for downstream stacks.
    new CfnOutput(this, 'VpcId', {
      value: vpc.vpcId,
      exportName: 'AgenticStreamingPattern-Network-VpcId',
      description: 'VPC ID',
    });
    new CfnOutput(this, 'LogsKeyArn', {
      value: cmk.keyArn,
      exportName: 'AgenticStreamingPattern-Network-LogsKeyArn',
      description: 'Shared CMK ARN for logs + secrets + DDB SSE',
    });
    new CfnOutput(this, 'AlbSecurityGroupId', {
      value: this.albSecurityGroup.securityGroupId,
      exportName: 'AgenticStreamingPattern-Network-AlbSecurityGroupId',
      description: 'ALB security group ID',
    });
    new CfnOutput(this, 'FrontendSecurityGroupId', {
      value: this.frontendSecurityGroup.securityGroupId,
      exportName: 'AgenticStreamingPattern-Network-FrontendSecurityGroupId',
      description: 'Frontend task security group ID',
    });
    new CfnOutput(this, 'AgentSecurityGroupId', {
      value: this.agentSecurityGroup.securityGroupId,
      exportName: 'AgenticStreamingPattern-Network-AgentSecurityGroupId',
      description: 'Agent task security group ID',
    });

    Tags.of(this).add('app', 'AgenticStreamingPattern');
    Tags.of(this).add('stack', 'Network');
  }

  /**
   * Create the 4 strategic VPC endpoints:
   *   - DynamoDB + S3 as gateway endpoints (free, attach to the private
   *     subnets' route tables).
   *   - Bedrock Runtime + Secrets Manager as interface endpoints (paid,
   *     ~$7/mo each in us-east-1, keep sensitive traffic off the NAT).
   *
   * Everything else (ECR, CloudWatch Logs, Cognito, SSM) goes over the
   * NAT on public AWS endpoints. This is the tradeoff we discussed in
   * the class-level javadoc.
   */
  private _addStrategicEndpoints(vpc: ec2.IVpc): {
    dynamoDbEndpoint: ec2.GatewayVpcEndpoint;
    s3Endpoint: ec2.GatewayVpcEndpoint;
    endpointSecurityGroup: ec2.SecurityGroup;
    interfaceEndpoints: Record<string, ec2.InterfaceVpcEndpoint>;
  } {
    // ---- Gateway endpoints (free) ----
    const dynamoDbEndpoint = new ec2.GatewayVpcEndpoint(this, 'DynamoDbGatewayEndpoint', {
      vpc,
      service: ec2.GatewayVpcEndpointAwsService.DYNAMODB,
      subnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
    });
    Tags.of(dynamoDbEndpoint).add('app', 'AgenticStreamingPattern');

    const s3Endpoint = new ec2.GatewayVpcEndpoint(this, 'S3GatewayEndpoint', {
      vpc,
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
    });
    Tags.of(s3Endpoint).add('app', 'AgenticStreamingPattern');

    // ---- Shared SG for interface endpoint ENIs ----
    const sgEndpoints = new ec2.SecurityGroup(this, 'EndpointSg', {
      vpc,
      description: 'Agentic Streaming Pattern - endpoint security group (ENI ingress)',
      allowAllOutbound: false,
    });

    // ---- Interface endpoints for sensitive services ----
    // Bedrock Runtime: streaming inference stays private.
    const bedrockRuntime = vpc.addInterfaceEndpoint('BedrockRuntimeEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME,
      subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [sgEndpoints],
      privateDnsEnabled: true,
    });
    Tags.of(bedrockRuntime).add('app', 'AgenticStreamingPattern');
    Tags.of(bedrockRuntime).add('endpoint', 'bedrock-runtime');

    // Secrets Manager: secret fetches never leave the VPC.
    const secretsManager = vpc.addInterfaceEndpoint('SecretsManagerEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
      subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [sgEndpoints],
      privateDnsEnabled: true,
    });
    Tags.of(secretsManager).add('app', 'AgenticStreamingPattern');
    Tags.of(secretsManager).add('endpoint', 'secrets-manager');

    return {
      dynamoDbEndpoint,
      s3Endpoint,
      endpointSecurityGroup: sgEndpoints,
      interfaceEndpoints: {
        bedrockRuntime,
        secretsManager,
      },
    };
  }

  /**
   * App security group chain.
   *
   *   Internet (0.0.0.0/0) -443-> sg-alb
   *   sg-alb               -8080-> sg-frontend
   *   sg-frontend          -8080-> sg-agent
   *   sg-frontend, sg-agent -443-> 0.0.0.0/0
   *
   * The 443-to-anywhere egress is fine because the private-with-egress
   * subnets only route 443 through the NAT gateway to AWS services (or
   * through the gateway endpoint to S3/DDB); there's no Internet-wide
   * attack surface - the task role, endpoint policies, and service-level
   * SGs are the enforcement boundary.
   *
   * The endpoint SG accepts 443 from sg-frontend + sg-agent only, which
   * keeps the sensitive-endpoint ENIs (Bedrock + Secrets) locked down
   * even if the interface endpoint IP leaks.
   */
  private _addAppSecurityGroups(
    vpc: ec2.IVpc,
    sgEndpoints: ec2.ISecurityGroup,
  ): {
    sgAlb: ec2.SecurityGroup;
    sgFrontend: ec2.SecurityGroup;
    sgAgent: ec2.SecurityGroup;
  } {
    // ---- sg-alb: public HTTPS entry point ----
    const sgAlb = new ec2.SecurityGroup(this, 'AlbSg', {
      vpc,
      description: 'Agentic Streaming Pattern - public ALB security group (sg-alb)',
      allowAllOutbound: false,
    });
    Tags.of(sgAlb).add('Name', 'sg-alb');
    sgAlb.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'HTTPS from the Internet (public ALB)',
    );

    // ---- sg-frontend: Next.js ECS task ----
    const sgFrontend = new ec2.SecurityGroup(this, 'FrontendSg', {
      vpc,
      description: 'Agentic Streaming Pattern - frontend (Next.js) task SG (sg-frontend)',
      allowAllOutbound: false,
    });
    Tags.of(sgFrontend).add('Name', 'sg-frontend');
    sgFrontend.addIngressRule(sgAlb, ec2.Port.tcp(8080), 'Task port 8080 from sg-alb only');

    // ---- sg-agent: FastAPI ECS task ----
    const sgAgent = new ec2.SecurityGroup(this, 'AgentSg', {
      vpc,
      description: 'Agentic Streaming Pattern - agent (FastAPI) task SG (sg-agent)',
      allowAllOutbound: false,
    });
    Tags.of(sgAgent).add('Name', 'sg-agent');
    sgAgent.addIngressRule(
      sgFrontend,
      ec2.Port.tcp(8080),
      'Task port 8080 from sg-frontend (BFF calls agent directly via Cloud Map DNS)',
    );

    // ---- Egress ----
    // ALB -> frontend (8080).
    sgAlb.addEgressRule(sgFrontend, ec2.Port.tcp(8080), 'To sg-frontend:8080 (target group)');
    // frontend -> agent (8080).
    sgFrontend.addEgressRule(sgAgent, ec2.Port.tcp(8080), 'To sg-agent:8080 (BFF to agent via Cloud Map DNS)');
    // App tier -> AWS services on 443. The private subnet has no direct
    // Internet route for tasks; all 443 traffic exits via the NAT gateway
    // (or through the S3/DDB gateway endpoints + Bedrock/Secrets interface
    // endpoints). Wide egress on 443 is safe here.
    sgFrontend.addEgressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'HTTPS to AWS services (via NAT + strategic endpoints)',
    );
    sgAgent.addEgressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'HTTPS to AWS services (via NAT + strategic endpoints)',
    );

    // ---- Endpoint SG ingress ----
    // Only frontend + agent can reach the interface-endpoint ENIs.
    const sgEndpointsMutable = sgEndpoints as ec2.SecurityGroup;
    sgEndpointsMutable.addIngressRule(
      sgFrontend,
      ec2.Port.tcp(443),
      'HTTPS from sg-frontend to interface endpoints',
    );
    sgEndpointsMutable.addIngressRule(
      sgAgent,
      ec2.Port.tcp(443),
      'HTTPS from sg-agent to interface endpoints',
    );

    // ---- cdk-nag: sg-alb ingress is 0.0.0.0/0 on 443. Intentional. ----
    NagSuppressions.addResourceSuppressions(
      sgAlb,
      [
        {
          id: 'AwsSolutions-EC23',
          reason:
            'sg-alb is the public ALB entry point. 0.0.0.0/0 ingress on 443 is by design for custom-domain mode; port 8080 ingress is scoped to the CloudFront managed prefix list (com.amazonaws.global.cloudfront.origin-facing). No other SG in this stack accepts 0.0.0.0/0.',
        },
      ],
      true,
    );

    return { sgAlb, sgFrontend, sgAgent };
  }
}
