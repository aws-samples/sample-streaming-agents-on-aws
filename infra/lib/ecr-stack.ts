import {
  Stack,
  StackProps,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Tags,
  aws_ecr as ecr,
  aws_kms as kms,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';

export interface EcrStackProps extends StackProps {
  /**
   * KMS CMK used to encrypt ECR image layers. Supplied by
   * {@link NetworkStack.logsKey} — the shared CMK already authorises
   * CloudWatch Logs, Secrets Manager, and DynamoDB; here we extend usage to
   * ECR so every data store in the pattern funnels through one customer-
   * managed key.
   */
  readonly encryptionKey: kms.IKey;
  /**
   * RemovalPolicy for the ECR repos. Default DESTROY so dev sandboxes clean
   * up fully (`emptyOnDelete` is also set to true in the DESTROY branch, so
   * `cdk destroy` can remove the repo even if images are still in it).
   * Production overrides to `RemovalPolicy.RETAIN`.
   */
  readonly repositoryRemovalPolicy?: RemovalPolicy;
}

/**
 * `EcrStack` — two ECR repositories, one per service image. Customers who
 * push images via their own CI/CD target these repos; the `cdk deploy`
 * happy path uses `DockerImageAsset` (in AgentStack / FrontendStack), which
 * builds and pushes to CDK's asset bucket, not these repos. Both paths are
 * valid — the repos exist so customers who want reproducible SBOMs have a
 * stable target.
 *
 * Scope (Task 7.6):
 *  - Two repositories: `agentic-streaming-pattern/frontend` and
 *    `agentic-streaming-pattern/agent`.
 *  - `imageScanOnPush=true`               (R6.5)
 *  - `imageTagMutability=IMMUTABLE`       (R6.5)
 *  - KMS encryption with the shared CMK    (R6.5)
 *  - Lifecycle policy: expire untagged > 14 days; keep last 10 tagged.
 *  - Dev default: `RemovalPolicy.DESTROY` with `emptyOnDelete=true` so
 *    `cdk destroy` completes cleanly.
 *
 * Design refs: §2.1 ECR in topology, §5.5 image hygiene.
 */
export class EcrStack extends Stack {
  public readonly frontendRepo: ecr.IRepository;
  public readonly agentRepo: ecr.IRepository;

  constructor(scope: Construct, id: string, props: EcrStackProps) {
    super(scope, id, props);

    const removalPolicy = props.repositoryRemovalPolicy ?? RemovalPolicy.DESTROY;
    const emptyOnDelete = removalPolicy === RemovalPolicy.DESTROY;

    // Lifecycle rules — `rulePriority` must be unique within the repo. The
    // "expire untagged" rule runs first; anything tagged gets capped at 10
    // retained images, so rebuilding often doesn't accumulate garbage.
    const lifecycleRules: ecr.LifecycleRule[] = [
      {
        rulePriority: 1,
        description: 'Expire untagged images older than 14 days',
        tagStatus: ecr.TagStatus.UNTAGGED,
        maxImageAge: Duration.days(14),
      },
      {
        rulePriority: 2,
        description: 'Retain at most 10 tagged images',
        tagStatus: ecr.TagStatus.ANY,
        maxImageCount: 10,
      },
    ];

    this.frontendRepo = this._buildRepo('FrontendRepo', 'agentic-streaming-pattern/frontend', {
      encryptionKey: props.encryptionKey,
      lifecycleRules,
      removalPolicy,
      emptyOnDelete,
    });

    this.agentRepo = this._buildRepo('AgentRepo', 'agentic-streaming-pattern/agent', {
      encryptionKey: props.encryptionKey,
      lifecycleRules,
      removalPolicy,
      emptyOnDelete,
    });

    // ---- Stack outputs ----
    new CfnOutput(this, 'FrontendRepositoryUri', {
      value: this.frontendRepo.repositoryUri,
      exportName: 'AgenticStreamingPattern-Ecr-FrontendRepositoryUri',
      description: 'ECR repository URI for the frontend (Next.js) image',
    });
    new CfnOutput(this, 'AgentRepositoryUri', {
      value: this.agentRepo.repositoryUri,
      exportName: 'AgenticStreamingPattern-Ecr-AgentRepositoryUri',
      description: 'ECR repository URI for the agent (FastAPI) image',
    });

    Tags.of(this).add('app', 'AgenticStreamingPattern');
    Tags.of(this).add('stack', 'Ecr');
  }

  private _buildRepo(
    id: string,
    repositoryName: string,
    opts: {
      encryptionKey: kms.IKey;
      lifecycleRules: ecr.LifecycleRule[];
      removalPolicy: RemovalPolicy;
      emptyOnDelete: boolean;
    },
  ): ecr.Repository {
    const repo = new ecr.Repository(this, id, {
      repositoryName,
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      encryption: ecr.RepositoryEncryption.KMS,
      encryptionKey: opts.encryptionKey,
      lifecycleRules: opts.lifecycleRules,
      removalPolicy: opts.removalPolicy,
      emptyOnDelete: opts.emptyOnDelete,
    });
    Tags.of(repo).add('app', 'AgenticStreamingPattern');
    return repo;
  }
}
