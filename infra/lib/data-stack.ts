import {
  Stack,
  StackProps,
  CfnOutput,
  Fn,
  RemovalPolicy,
  Tags,
  Duration,
  aws_dynamodb as dynamodb,
  aws_iam as iam,
  aws_kms as kms,
  aws_lambda as lambda,
  aws_logs as logs,
} from 'aws-cdk-lib';
import { Provider } from 'aws-cdk-lib/custom-resources';
import * as cdk from 'aws-cdk-lib';
import * as path from 'node:path';
import { Construct } from 'constructs';
import { NagSuppressions } from 'cdk-nag';
import { getDomainTables, type DomainTableSpec } from '../config/tables';

// Path to the repo-level `scripts/` directory, which contains the seeder
// (`seed_ddb.py`), the ACT scoring helpers (`act_scoring.py`), and the
// Lambda entry point (`index.py`). The asset is bundled verbatim — no
// pip install at synth time — so Docker is not required. numpy is
// supplied by the AWS-managed AWSSDKPandas layer attached below.
const SCRIPTS_ASSET_PATH = path.resolve(__dirname, '..', '..', 'scripts');

// AWS-managed AWSSDKPandas layer (bundles numpy, pandas, scipy, boto3).
// The layer is published in every commercial region under this account
// id; version can be pinned via context (`asp:awsSdkPandasLayerVersion`).
// Layer ARN reference: https://docs.aws.amazon.com/lambda/latest/dg/python-layers.html
const AWS_SDK_PANDAS_ACCOUNT = '336392948345';
const AWS_SDK_PANDAS_LAYER = 'AWSSDKPandas-Python312';
const AWS_SDK_PANDAS_DEFAULT_VERSION = 15;

export interface DataStackProps extends StackProps {
  /**
   * KMS CMK for DynamoDB SSE. Supplied by `NetworkStack.logsKey`. Using a
   * single CMK across logs/secrets/DDB is deliberate — Task 1.4 extended the
   * key policy to authorise these services via `kms:ViaService`.
   */
  readonly encryptionKey: kms.IKey;
  /**
   * RemovalPolicy for the DynamoDB tables. Default DESTROY so dev sandboxes
   * clean up fully; override to RETAIN in production.
   */
  readonly tableRemovalPolicy?: RemovalPolicy;
}

/**
 * `DataStack` — DynamoDB tables and the seeder custom-resource shell.
 *
 * Scope (Task 2.1 + 2.2 + 2.4):
 *  - Generic Sessions + Messages tables (PK / SK / TTL / GSI) — always shipped.
 *  - Demo / domain tables resolved from `config/tables.ts` (5 tables for the
 *    pediatric asthma demo; customers edit that file to retarget).
 *  - A seeder Lambda + custom-resource provider wired as a no-op that emits
 *    `{status: "skipped"}` until Phase 6 replaces the handler with real seed
 *    code.
 *
 * Every table shares the same security baseline:
 *  - PAY_PER_REQUEST (on-demand; no capacity planning)
 *  - PointInTimeRecovery enabled  (R6.3)
 *  - SSE with the supplied CMK   (R6.3)
 *  - TTL attribute only on Sessions and Messages (R4.4)
 *
 * Design refs: §4.1, §4.2, §8.3, §8.4.
 * Requirements: R4.1–R4.4, R6.3, R6.6, R7.1, R7.2.
 */
export class DataStack extends Stack {
  public readonly sessionsTable: dynamodb.ITable;
  public readonly messagesTable: dynamodb.ITable;
  /**
   * Demo / domain tables keyed by their `DomainTableSpec.id`. Phase 7 task
   * roles will be scoped to the ARNs in this map.
   */
  public readonly domainTables: Record<string, dynamodb.ITable>;
  /** Seeder Lambda log group (exposed for observability stack wiring). */
  public readonly seederLogGroup: logs.ILogGroup;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);

    const removalPolicy = props.tableRemovalPolicy ?? RemovalPolicy.DESTROY;

    const baseTableProps: Pick<
      dynamodb.TableProps,
      | 'billingMode'
      | 'pointInTimeRecoverySpecification'
      | 'encryption'
      | 'encryptionKey'
      | 'removalPolicy'
    > = {
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: props.encryptionKey,
      removalPolicy,
    };

    // ---- Sessions table (generic, shipped) ----
    const sessions = new dynamodb.Table(this, 'Sessions', {
      ...baseTableProps,
      tableName: `${this.stackName}-Sessions`,
      partitionKey: { name: 'session_id', type: dynamodb.AttributeType.STRING },
      timeToLiveAttribute: 'ttl',
    });
    sessions.addGlobalSecondaryIndex({
      indexName: 'by_user',
      partitionKey: { name: 'user_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_at', type: dynamodb.AttributeType.STRING },
    });
    this.sessionsTable = sessions;

    // ---- Messages table (generic, shipped) ----
    const messages = new dynamodb.Table(this, 'Messages', {
      ...baseTableProps,
      tableName: `${this.stackName}-Messages`,
      partitionKey: { name: 'session_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_at', type: dynamodb.AttributeType.STRING },
      timeToLiveAttribute: 'ttl',
    });
    this.messagesTable = messages;

    // ---- Domain tables (from config/tables.ts) ----
    const domainSpecs = getDomainTables();
    this.domainTables = {};
    for (const spec of domainSpecs) {
      const table = this._buildDomainTable(spec, baseTableProps);
      this.domainTables[spec.id] = table;
    }

    // ---- Seeder custom-resource shell (Task 2.4) ----
    const { logGroup } = this._addSeederCustomResource(domainSpecs, props.encryptionKey);
    this.seederLogGroup = logGroup;

    // ---- Stack outputs ----
    new CfnOutput(this, 'SessionsTableName', {
      value: sessions.tableName,
      exportName: 'AgenticStreamingPattern-Data-SessionsTableName',
      description: 'DynamoDB table name: Sessions (generic, shipped)',
    });
    new CfnOutput(this, 'MessagesTableName', {
      value: messages.tableName,
      exportName: 'AgenticStreamingPattern-Data-MessagesTableName',
      description: 'DynamoDB table name: Messages (generic, shipped)',
    });
    new CfnOutput(this, 'DomainTableIds', {
      value: Fn.join(
        ',',
        domainSpecs.map((s) => s.id),
      ),
      exportName: 'AgenticStreamingPattern-Data-DomainTableIds',
      description: 'Comma-joined domain table IDs (from config/tables.ts)',
    });

    Tags.of(this).add('app', 'AgenticStreamingPattern');
    Tags.of(this).add('stack', 'Data');
  }

  private _buildDomainTable(
    spec: DomainTableSpec,
    baseProps: Pick<
      dynamodb.TableProps,
      | 'billingMode'
      | 'pointInTimeRecoverySpecification'
      | 'encryption'
      | 'encryptionKey'
      | 'removalPolicy'
    >,
  ): dynamodb.Table {
    const table = new dynamodb.Table(this, spec.id, {
      ...baseProps,
      tableName: `${this.stackName}-${spec.name}`,
      partitionKey: spec.partitionKey,
      sortKey: spec.sortKey,
    });
    for (const gsi of spec.globalSecondaryIndexes ?? []) {
      table.addGlobalSecondaryIndex({
        indexName: gsi.indexName,
        partitionKey: gsi.partitionKey,
        sortKey: gsi.sortKey,
      });
    }
    Tags.of(table).add('domainTable', spec.id);
    return table;
  }

  /**
   * Seeder custom resource (Task 6.5).
   *
   * Packages `scripts/` (seed_ddb.py + act_scoring.py + index.py) as a
   * Lambda asset and wires it into a CloudFormation custom resource. The
   * Lambda handler is `index.handler`, which translates CFN Create / Update
   * events into `seed_ddb.seed_demo_data(seed)` calls. Delete is a no-op.
   *
   * numpy is supplied by the AWS-managed AWSSDKPandas layer attached here;
   * that layer is published in every commercial region under a fixed
   * account ID (`336392948345`). Customers who deploy into non-commercial
   * partitions override via the `asp:awsSdkPandasLayerArn` context key.
   *
   * Reseed trigger: the `ForceUpdateKey` custom-resource property is bound
   * to the `asp:seedVersion` CDK context value. Bumping that context
   * (`cdk deploy -c asp:seedVersion=v2`) triggers a reseed on the next
   * `cdk deploy` because CFN sees a property diff; leaving it unchanged
   * means plain stack updates do NOT re-run the seeder.
   *
   * The Lambda role is scoped to `BatchWriteItem | PutItem | DescribeTable`
   * on exactly the demo table ARNs. Generic Sessions + Messages are NOT
   * writable by the seeder — their rows belong to runtime traffic.
   */
  private _addSeederCustomResource(
    domainSpecs: DomainTableSpec[],
    encryptionKey: kms.IKey,
  ): {
    logGroup: logs.LogGroup;
  } {
    const seederLogGroup = new logs.LogGroup(this, 'SeederLogGroup', {
      logGroupName: `/asp/seeder/${this.stackName}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // Build the exact list of table ARNs the seeder can write to. Generic
    // Sessions / Messages are intentionally excluded — seed data is
    // domain-only. GSIs are included so a GSI-backed write path is allowed.
    const seederWriteArns = domainSpecs.flatMap((spec) => {
      const table = this.domainTables[spec.id];
      const arns: string[] = [table.tableArn];
      for (const gsi of spec.globalSecondaryIndexes ?? []) {
        arns.push(`${table.tableArn}/index/${gsi.indexName}`);
      }
      return arns;
    });

    // Resolve the AWSSDKPandas layer ARN. A context override is supported
    // for non-commercial partitions or version pins; otherwise we use the
    // published ARN for the current region.
    const layerArnOverride = this.node.tryGetContext('asp:awsSdkPandasLayerArn') as
      | string
      | undefined;
    const layerVersion =
      (this.node.tryGetContext('asp:awsSdkPandasLayerVersion') as number | string | undefined) ??
      AWS_SDK_PANDAS_DEFAULT_VERSION;
    const layerArn =
      layerArnOverride ??
      `arn:${this.partition}:lambda:${this.region}:${AWS_SDK_PANDAS_ACCOUNT}:layer:${AWS_SDK_PANDAS_LAYER}:${layerVersion}`;
    const numpyLayer = lambda.LayerVersion.fromLayerVersionArn(this, 'AwsSdkPandasLayer', layerArn);

    // Env vars match the names the seeder reads at runtime
    // (`scripts/seed_ddb.py`). Generic Sessions / Messages deliberately
    // NOT exposed here — the seeder doesn't write them.
    const seedEnv: Record<string, string> = {
      ASP_PATIENTS_TABLE: this.domainTables['Patients'].tableName,
      ASP_SYMPTOM_ENTRIES_TABLE: this.domainTables['SymptomEntries'].tableName,
      ASP_ACT_SCORES_TABLE: this.domainTables['ActScores'].tableName,
      ASP_ENVIRONMENTAL_READINGS_TABLE: this.domainTables['EnvironmentalReadings'].tableName,
      ASP_PATIENT_REGION_TABLE: this.domainTables['PatientRegion'].tableName,
    };

    const seederLambda = new lambda.Function(this, 'SeederLambda', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      logGroup: seederLogGroup,
      timeout: Duration.minutes(15),
      reservedConcurrentExecutions: 1,
      memorySize: 1024,
      // Option A from the task spec: asset-bundled scripts/ directory.
      // No bundling / Docker required — we ship the .py files verbatim and
      // numpy comes from the attached AWSSDKPandas layer. `__init__.py` is
      // excluded because at Lambda runtime the deployment root is on sys.path
      // and modules are imported flat (e.g. `import seed_ddb`); outside the
      // Lambda, tests import `scripts.seed_ddb` via the repo-root layout, so
      // the `__init__.py` exists there but doesn't ship to Lambda.
      code: lambda.Code.fromAsset(SCRIPTS_ASSET_PATH, {
        exclude: [
          '__pycache__',
          '*.pyc',
          '.pytest_cache',
          '.ruff_cache',
          '__init__.py',
          'install-hooks.sh',
          '.gitkeep',
        ],
      }),
      layers: [numpyLayer],
      environment: seedEnv,
      description:
        'Agentic Streaming Pattern - DynamoDB seeder (seed_ddb.seed_demo_data); triggered by asp:seedVersion context diff',
    });

    // Scope the Lambda role to the exact demo table ARNs + their indexes.
    seederLambda.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'SeederWriteDomainTables',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:BatchWriteItem', 'dynamodb:PutItem', 'dynamodb:DescribeTable'],
        resources: seederWriteArns,
      }),
    );

    // DynamoDB SSE with the customer-managed CMK requires the caller to hold
    // kms:GenerateDataKey + kms:Decrypt for encrypted row I/O. Scoped to the
    // shared CMK ARN; actions are the exact pair DDB needs (no wildcards),
    // so cdk-nag stays clean. The CMK policy already narrows usage to
    // DynamoDB via `kms:ViaService` in this region.
    seederLambda.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'SeederKmsForDdbSse',
        effect: iam.Effect.ALLOW,
        actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
        resources: [encryptionKey.keyArn],
      }),
    );

    // A Provider wraps the seeder Lambda so the custom resource follows the
    // standard CFN event lifecycle (Create/Update/Delete).
    const provider = new Provider(this, 'SeederProvider', {
      onEventHandler: seederLambda,
    });

    // ForceUpdateKey — bumping `asp:seedVersion` (cdk deploy -c asp:seedVersion=vN)
    // forces a reseed because CFN sees a property change and triggers Update.
    // Plain stack updates without a context change are no-ops at the seeder.
    const seedVersion = (this.node.tryGetContext('asp:seedVersion') as string | undefined) ?? 'v1';
    new cdk.CustomResource(this, 'SeederCustomResource', {
      serviceToken: provider.serviceToken,
      properties: {
        ForceUpdateKey: seedVersion,
        DomainTableIds: domainSpecs.map((s) => s.id).join(','),
        Seed: '42',
      },
    });

    // ---- cdk-nag suppressions for CDK-managed Provider internals ----
    NagSuppressions.addResourceSuppressions(
      provider,
      [
        {
          id: 'AwsSolutions-IAM4',
          reason:
            'CDK custom-resource provider framework attaches AWSLambdaBasicExecutionRole to its internal helper lambda. Not customer-facing; no app credentials pass through it.',
        },
        {
          id: 'AwsSolutions-IAM5',
          reason:
            'CDK custom-resource provider framework grants lambda:InvokeFunction with a wildcard suffix on the user lambda ARN (version suffix). The resource root is already scoped.',
        },
        {
          id: 'AwsSolutions-L1',
          reason:
            'CDK-managed provider lambda runtime is controlled by the CDK version, not this pattern; upgrade handled by aws-cdk-lib version bump.',
        },
      ],
      true,
    );

    NagSuppressions.addResourceSuppressions(
      seederLambda,
      [
        {
          id: 'AwsSolutions-IAM4',
          reason:
            'CDK `lambda.Function` attaches AWSLambdaBasicExecutionRole by default to enable CloudWatch Logs writes. The role has no other policies and the log group is provisioned explicitly above.',
          appliesTo: [
            'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
          ],
        },
        {
          id: 'AwsSolutions-IAM5',
          reason:
            'Seeder role CloudWatch Logs statement uses a wildcard log-stream ARN scoped to its own log group, which is provisioned explicitly above (no permission drift).',
          appliesTo: ['Resource::*'],
        },
        {
          id: 'AwsSolutions-L1',
          reason:
            'Seeder runtime is pinned to Python 3.12 to match the AWSSDKPandas-Python312 managed layer (which provides numpy + pandas + scipy). Bumping beyond 3.12 requires a coordinated layer upgrade. This is a deliberate compatibility choice, not tech debt.',
        },
      ],
      true,
    );

    return { logGroup: seederLogGroup };
  }
}
