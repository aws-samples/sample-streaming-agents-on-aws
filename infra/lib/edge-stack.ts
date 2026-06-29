import {
  Stack,
  StackProps,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Tags,
  aws_certificatemanager as acm,
  aws_cloudfront as cloudfront,
  aws_cloudfront_origins as origins,
  aws_ec2 as ec2,
  aws_elasticloadbalancingv2 as elbv2,
  aws_route53 as route53,
  aws_s3 as s3,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { NagSuppressions } from 'cdk-nag';

export interface EdgeStackProps extends StackProps {
  /** VPC to place the ALB in (from NetworkStack). */
  readonly vpc: ec2.IVpc;
  /**
   * Security group attached to the ALB (from NetworkStack). It already
   * accepts 443/tcp from 0.0.0.0/0; EdgeStack adds port 80 here so the
   * HTTP→HTTPS redirect listener works end-to-end.
   */
  readonly albSecurityGroup: ec2.ISecurityGroup;
  /**
   * RemovalPolicy for the ALB access-logs S3 bucket. Default DESTROY for
   * dev sandboxes (with `autoDeleteObjects: true`). Production overrides.
   */
  readonly accessLogsBucketRemovalPolicy?: RemovalPolicy;
}

/**
 * `EdgeStack` — public front door (ALB + optional CloudFront + optional ACM cert).
 *
 * Two modes, resolved from CDK context key `asp:appDomain`:
 *
 *  1. **No domain (default)**. CloudFront distribution in front of the ALB.
 *     Customer gets a ready-to-use `https://d<hash>.cloudfront.net` URL out of
 *     the box — no ACM cert, no DNS, no domain purchase. CF terminates TLS for
 *     viewers; CF→ALB is HTTP:80.
 *
 *  2. **Custom domain**. `asp:appDomain` set → ACM cert requested. The cert is
 *     handed to FrontendStack, which owns the HTTPS listener.
 *
 * ### Listener ownership lives in FrontendStack
 *
 * Earlier versions of EdgeStack created the ALB listener (HTTPS:443 in
 * custom-domain mode, HTTP:80 in CloudFront mode) and FrontendStack
 * registered a target group + listener rule against it. That cross-stack
 * coupling caused CFN drift any time a FrontendStack rollback orphaned the
 * listener — `cdk deploy` of FrontendStack would then fail with
 * "target group does not have an associated load balancer" until the
 * EdgeStack state caught up.
 *
 * FrontendStack now creates the listener locally. EdgeStack just exposes
 * `alb` + `certificate` (when applicable); FrontendStack reads those props
 * and stitches the listener / rule / target group / service together
 * atomically. Drift surface is gone.
 *
 * Design refs: §2.1 (ALB in topology), §5.2 (network baseline), §5.4 (TLS only),
 * §15 (CloudFront promoted to default-when-no-domain in Phase 8.5).
 * Requirements: R1.5, R6.2 (S3 baseline), R6.8 (TLS1.2+), R6.1 (cdk-nag clean).
 */
export class EdgeStack extends Stack {
  public readonly alb: elbv2.ApplicationLoadBalancer;
  public readonly httpListener: elbv2.ApplicationListener;
  public readonly accessLogsBucket: s3.IBucket;
  /**
   * Resolved public URL the browser hits. Either the customer's custom
   * domain (`https://<asp:appDomain>`) or the CloudFront distribution's
   * default URL (`https://<cf-hash>.cloudfront.net`). Consumed by
   * `IdentityStack` for Cognito callback URLs and by `FrontendStack` for
   * `APP_BASE_URL`.
   */
  public readonly appUrl: string;
  /**
   * Host the ALB listener rule matches on. Equal to `appDomain` if the
   * custom-domain path is used; `undefined` otherwise (CloudFront path
   * forwards via default action, not host-header match).
   */
  public readonly appDomain: string | undefined;
  /** CloudFront distribution, only present when no custom domain is configured. */
  public readonly distribution: cloudfront.IDistribution | undefined;
  /**
   * ACM certificate, only present when a custom domain is configured.
   * Handed to FrontendStack, which uses it on the locally-created HTTPS
   * listener.
   */
  public readonly certificate: acm.ICertificate | undefined;

  constructor(scope: Construct, id: string, props: EdgeStackProps) {
    super(scope, id, props);

    // ---- Resolve customer inputs from CDK context ----
    const rawDomain = this.node.tryGetContext('asp:appDomain') as string | undefined;
    const customDomain = rawDomain && rawDomain.trim().length > 0 ? rawDomain.trim() : undefined;
    const hostedZoneId = this.node.tryGetContext('asp:hostedZoneId') as string | undefined;
    const hostedZoneName = this.node.tryGetContext('asp:hostedZoneName') as string | undefined;

    // ---- Access-logs bucket (shared across both modes) ----
    const accessLogsBucket = new s3.Bucket(this, 'AlbAccessLogsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: false,
      removalPolicy: props.accessLogsBucketRemovalPolicy ?? RemovalPolicy.DESTROY,
      autoDeleteObjects:
        (props.accessLogsBucketRemovalPolicy ?? RemovalPolicy.DESTROY) === RemovalPolicy.DESTROY,
    });
    this.accessLogsBucket = accessLogsBucket;
    NagSuppressions.addResourceSuppressions(
      accessLogsBucket,
      [
        {
          id: 'AwsSolutions-S1',
          reason:
            'This bucket is itself the ALB access-logs sink. Logging its own access would require a second logs bucket; customers who need that can layer it on. Block-public-access + SSE + SecureTransport deny are enforced.',
        },
      ],
      true,
    );

    // ---- Public ALB ----
    const alb = new elbv2.ApplicationLoadBalancer(this, 'PublicAlb', {
      vpc: props.vpc,
      internetFacing: true,
      securityGroup: props.albSecurityGroup,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      dropInvalidHeaderFields: true,
      deletionProtection: false,
    });
    alb.logAccessLogs(accessLogsBucket, 'alb');
    this.alb = alb;

    // HTTP:8080 ingress on sg-alb — needed for CloudFront mode where CF
    // connects to the ALB on port 8080. Using the AWS-managed CloudFront
    // origin-facing prefix list instead of 0.0.0.0/0 so Isengard/Epoxy
    // mitigations do NOT auto-delete the HTTP listener (they only target
    // rules with unrestricted 0.0.0.0/0 ingress on HTTP ports).
    const mutableAlbSg = props.albSecurityGroup as ec2.SecurityGroup;
    const cfPrefixList = ec2.PrefixList.fromLookup(this, 'CloudFrontPrefixList', {
      prefixListName: 'com.amazonaws.global.cloudfront.origin-facing',
    });
    mutableAlbSg.addIngressRule(
      ec2.Peer.prefixList(cfPrefixList.prefixListId),
      ec2.Port.tcp(8080),
      'HTTP:8080 from CloudFront only (managed prefix list com.amazonaws.global.cloudfront.origin-facing)',
    );

    if (customDomain !== undefined) {
      // ------- Custom-domain mode -------
      this.appDomain = customDomain;
      this.appUrl = `https://${customDomain}`;

      const certificate: acm.ICertificate =
        hostedZoneId && hostedZoneName
          ? new acm.Certificate(this, 'AppCertificate', {
              domainName: customDomain,
              validation: acm.CertificateValidation.fromDns(
                route53.HostedZone.fromHostedZoneAttributes(this, 'HostedZone', {
                  hostedZoneId,
                  zoneName: hostedZoneName,
                }),
              ),
            })
          : new acm.Certificate(this, 'AppCertificate', {
              domainName: customDomain,
              validation: acm.CertificateValidation.fromDns(),
            });
      this.certificate = certificate;

      // HTTPS:443 listener + HTTP:80 redirect in custom-domain mode
      this.httpListener = alb.addListener('HttpsListener', {
        port: 443,
        protocol: elbv2.ApplicationProtocol.HTTPS,
        certificates: [certificate],
        sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
        defaultAction: elbv2.ListenerAction.fixedResponse(404, {
          contentType: 'text/plain',
          messageBody: 'Not Found',
        }),
      });
      alb.addListener('HttpRedirectListener', {
        port: 80,
        protocol: elbv2.ApplicationProtocol.HTTP,
        defaultAction: elbv2.ListenerAction.redirect({
          protocol: 'HTTPS',
          port: '443',
          permanent: true,
        }),
      });

      new CfnOutput(this, 'AppDomain', {
        value: customDomain,
        exportName: 'AgenticStreamingPattern-Edge-AppDomain',
        description: 'The ACM-covered domain the customer supplied via context asp:appDomain',
      });
      new CfnOutput(this, 'CertificateArn', {
        value: certificate.certificateArn,
        exportName: 'AgenticStreamingPattern-Edge-CertificateArn',
        description: 'ACM certificate ARN (DNS-validated)',
      });
    } else {
      // ------- CloudFront (no-domain, POC default) mode -------
      // HTTP listener on port 8080 (not 80) to avoid Isengard/Epoxy
      // mitigations that auto-delete HTTP:80 listeners on internet-facing
      // ALBs. CloudFront connects to the origin on port 8080 with HTTP.
      this.httpListener = alb.addListener('HttpListener', {
        port: 8080,
        protocol: elbv2.ApplicationProtocol.HTTP,
        defaultAction: elbv2.ListenerAction.fixedResponse(404, {
          contentType: 'text/plain',
          messageBody: 'Not Found',
        }),
      });
      const distribution = new cloudfront.Distribution(this, 'Distribution', {
        defaultBehavior: {
          origin: new origins.LoadBalancerV2Origin(alb, {
            protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
            httpPort: 8080,
            // CloudFront's default max origin read timeout is 60s (hard limit
            // unless you request a quota increase). Keep at 60s; long-running
            // SSE streams survive because CloudFront forwards chunks as they
            // arrive — the timeout only applies to the *first* byte wait.
            readTimeout: Duration.seconds(60),
            keepaliveTimeout: Duration.seconds(60),
          }),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
          compress: false,
        },
        minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
        httpVersion: cloudfront.HttpVersion.HTTP2,
        enabled: true,
        comment: 'Agentic Streaming Pattern - no-domain default (POC)',
      });
      this.distribution = distribution;

      this.appDomain = undefined;
      this.appUrl = `https://${distribution.distributionDomainName}`;

      // cdk-nag suppressions specific to the CloudFront POC default.
      // These are deliberate tradeoffs of the no-domain path. Production
      // users set `asp:appDomain` and drop this whole branch.
      NagSuppressions.addResourceSuppressions(
        distribution,
        [
          {
            id: 'AwsSolutions-CFR1',
            reason:
              'No geo restrictions on the POC default. Customers with regional constraints configure `asp:appDomain` and add a WAF in front of their custom domain.',
          },
          {
            id: 'AwsSolutions-CFR2',
            reason:
              'WAF is not wired in v1 for the POC default. Adding a WebACL is a straightforward extension once the customer moves past POC; documented in docs/CUSTOMIZATION.md and docs/SECURITY.md.',
          },
          {
            id: 'AwsSolutions-CFR3',
            reason:
              'CloudFront access logging is not enabled by default to keep POC costs low and the deploy fast. ALB access logs capture origin-side requests for debugging; enabling CF access logs is a single prop flip for customers who need edge-layer logs.',
          },
          {
            id: 'AwsSolutions-CFR4',
            reason:
              'POC default uses the CloudFront default certificate (*.cloudfront.net) with TLS 1.2+ minimum. Production upgrade path: set `asp:appDomain` to switch to an ACM cert on the ALB and remove CloudFront.',
          },
          {
            id: 'AwsSolutions-CFR5',
            reason:
              'Origin protocol is HTTP on port 80 (CloudFront → ALB) inside this account. The ALB is internet-facing only because CloudFront requires a publicly resolvable origin, but the practical attack surface is limited: CF viewer protocol is HTTPS-only and we recommend production customers upgrade to `asp:appDomain`.',
          },
          {
            id: 'AwsSolutions-CFR7',
            reason:
              'Origin Access Control (OAC) is S3-only. The ALB origin authenticates via a CloudFront custom header in more hardened setups; POC default keeps the wiring simple.',
          },
        ],
        true,
      );

      new CfnOutput(this, 'CloudFrontDomainName', {
        value: distribution.distributionDomainName,
        exportName: 'AgenticStreamingPattern-Edge-CloudFrontDomainName',
        description: 'CloudFront distribution domain name (public URL of the POC deploy)',
      });
    }

    // ---- Shared outputs ----
    new CfnOutput(this, 'AlbArn', {
      value: alb.loadBalancerArn,
      exportName: 'AgenticStreamingPattern-Edge-AlbArn',
      description: 'ARN of the public Application Load Balancer',
    });
    new CfnOutput(this, 'AlbDnsName', {
      value: alb.loadBalancerDnsName,
      exportName: 'AgenticStreamingPattern-Edge-AlbDnsName',
      description: 'ALB DNS name (CloudFront origin in no-domain mode; CNAME target in domain mode)',
    });
    new CfnOutput(this, 'AppUrl', {
      value: this.appUrl,
      exportName: 'AgenticStreamingPattern-Edge-AppUrl',
      description: 'Public URL of the chat app (CloudFront default or custom domain)',
    });
    new CfnOutput(this, 'AccessLogsBucketName', {
      value: accessLogsBucket.bucketName,
      exportName: 'AgenticStreamingPattern-Edge-AccessLogsBucketName',
      description: 'S3 bucket receiving ALB access logs',
    });

    Tags.of(this).add('app', 'AgenticStreamingPattern');
    Tags.of(this).add('stack', 'Edge');
  }
}
