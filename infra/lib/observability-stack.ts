import * as path from 'node:path';
import * as fs from 'node:fs';
import {
  Stack,
  StackProps,
  CfnOutput,
  Duration,
  Tags,
  aws_cloudwatch as cloudwatch,
  aws_cloudwatch_actions as cwactions,
  aws_dynamodb as dynamodb,
  aws_ecs as ecs,
  aws_elasticloadbalancingv2 as elbv2,
  aws_kms as kms,
  aws_logs as logs,
  aws_sns as sns,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { NagSuppressions } from 'cdk-nag';

import { METRICS_NAMESPACE } from './observability-constants';

/** Static shape of `infra/observability/queries.json`. */
interface SavedQuery {
  readonly name: string;
  readonly queryString: string;
}

interface SavedQueriesFile {
  readonly queries: SavedQuery[];
}

export interface ObservabilityStackProps extends StackProps {
  readonly alb: elbv2.ApplicationLoadBalancer;
  /** Frontend target group — source for TargetResponseTime p95. */
  readonly frontendTargetGroup: elbv2.ApplicationTargetGroup;
  readonly agentLogGroup: logs.ILogGroup;
  readonly frontendLogGroup: logs.ILogGroup;
  readonly agentService: ecs.IService;
  readonly frontendService: ecs.IService;
  /** DynamoDB tables to alarm on for `ThrottledRequests` (one alarm per table). */
  readonly ddbTables: dynamodb.ITable[];
  readonly clusterName: string;
  /** Shared CMK (encrypts the SNS topic at rest). */
  readonly alarmsKey: kms.IKey;
}

/**
 * `ObservabilityStack` — CloudWatch dashboard, alarms, SNS topic, and saved
 * Log Insights queries for the Agentic Streaming Pattern (Phase 8 / R8.3–R8.5).
 *
 * Scope:
 *  - SNS topic `agentic-streaming-pattern/alarms`, KMS-encrypted with the
 *    shared CMK, `enforceSSL = true`. No subscriptions — customers subscribe
 *    manually (avoids the email-confirm ClickOps step).
 *  - Dashboard `agentic-streaming-pattern` with six widgets tied to the
 *    EMF metrics emitted by `backend/app/metrics.py` plus ALB + DDB
 *    CloudWatch-native metrics.
 *  - Alarms (all `SNS-notify`): ALB 5xx ratio > 1%/5min; agent p95 first-token
 *    latency > 4s/10min; Bedrock throttles > 0/1min; per-table DDB
 *    `ThrottledRequests > 0`/1min; `auth.denied` sum > 50/5min.
 *  - Saved Log Insights queries loaded from `infra/observability/queries.json`.
 */
export class ObservabilityStack extends Stack {
  public readonly alarmTopic: sns.ITopic;
  public readonly dashboard: cloudwatch.Dashboard;
  public readonly alarms: cloudwatch.IAlarm[];

  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);

    // ---- SNS alarm topic (CMK-encrypted, HTTPS-only) ----
    const alarmTopic = new sns.Topic(this, 'AlarmTopic', {
      topicName: 'agentic-streaming-pattern-alarms',
      displayName: 'Agentic Streaming Pattern alarms',
      masterKey: props.alarmsKey,
      enforceSSL: true,
    });
    this.alarmTopic = alarmTopic;

    const snsAction = new cwactions.SnsAction(alarmTopic);
    const alarms: cloudwatch.IAlarm[] = [];

    // ---- Reusable metric helpers ------------------------------------------

    const albDim = {
      LoadBalancer: props.alb.loadBalancerFullName,
    };
    const tgDim = {
      LoadBalancer: props.alb.loadBalancerFullName,
      TargetGroup: props.frontendTargetGroup.targetGroupFullName,
    };

    const alb5xx = new cloudwatch.Metric({
      namespace: 'AWS/ApplicationELB',
      metricName: 'HTTPCode_ELB_5XX_Count',
      dimensionsMap: albDim,
      statistic: 'Sum',
      period: Duration.minutes(1),
    });
    const albRequestCount = new cloudwatch.Metric({
      namespace: 'AWS/ApplicationELB',
      metricName: 'RequestCount',
      dimensionsMap: albDim,
      statistic: 'Sum',
      period: Duration.minutes(1),
    });
    const albTargetResponseTimeP95 = new cloudwatch.Metric({
      namespace: 'AWS/ApplicationELB',
      metricName: 'TargetResponseTime',
      dimensionsMap: tgDim,
      statistic: 'p95',
      period: Duration.minutes(1),
    });

    const firstTokenLatency = (stat: string): cloudwatch.Metric =>
      new cloudwatch.Metric({
        namespace: METRICS_NAMESPACE,
        metricName: 'first_token_latency_ms',
        statistic: stat,
        period: Duration.minutes(1),
      });

    const tokensIn = new cloudwatch.Metric({
      namespace: METRICS_NAMESPACE,
      metricName: 'tokens_in',
      statistic: 'Sum',
      period: Duration.minutes(5),
    });
    const tokensOut = new cloudwatch.Metric({
      namespace: METRICS_NAMESPACE,
      metricName: 'tokens_out',
      statistic: 'Sum',
      period: Duration.minutes(5),
    });

    const bedrockThrottles = new cloudwatch.Metric({
      namespace: METRICS_NAMESPACE,
      metricName: 'bedrock_throttles',
      statistic: 'Sum',
      period: Duration.minutes(1),
    });

    const authDeniedByReason = (reason: string): cloudwatch.Metric =>
      new cloudwatch.Metric({
        namespace: METRICS_NAMESPACE,
        metricName: 'auth.denied',
        dimensionsMap: { reason },
        statistic: 'Sum',
        period: Duration.minutes(5),
      });

    // ---- Dashboard (six widgets) ------------------------------------------
    const dashboard = new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: 'agentic-streaming-pattern',
      defaultInterval: Duration.hours(1),
    });
    this.dashboard = dashboard;

    // Widget 1: ALB 5xx count + ratio (via MathExpression).
    const alb5xxRatio = new cloudwatch.MathExpression({
      expression: '100 * (m5xx / IF(mReq > 0, mReq, 1))',
      label: 'ALB 5xx ratio (%)',
      period: Duration.minutes(5),
      usingMetrics: {
        m5xx: alb5xx,
        mReq: albRequestCount,
      },
    });
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'ALB: 5xx count + ratio',
        left: [alb5xx.with({ label: '5xx count', period: Duration.minutes(5) })],
        right: [alb5xxRatio],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Frontend TG: p95 TargetResponseTime',
        left: [albTargetResponseTimeP95.with({ label: 'p95 (s)' })],
        width: 12,
        height: 6,
      }),
    );

    // Widget 3: first_token_latency_ms p50/p95/p99.
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Agent: first_token_latency_ms (p50 / p95 / p99)',
        left: [
          firstTokenLatency('p50').with({ label: 'p50' }),
          firstTokenLatency('p95').with({ label: 'p95' }),
          firstTokenLatency('p99').with({ label: 'p99' }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Agent: token usage (sum, 5-min buckets)',
        left: [tokensIn.with({ label: 'tokens_in' }), tokensOut.with({ label: 'tokens_out' })],
        width: 12,
        height: 6,
      }),
    );

    // Widget 5: DDB ThrottledRequests across all 7 tables.
    const ddbThrottleMetrics = props.ddbTables.map(
      (t) =>
        new cloudwatch.Metric({
          namespace: 'AWS/DynamoDB',
          metricName: 'ThrottledRequests',
          dimensionsMap: { TableName: t.tableName },
          statistic: 'Sum',
          period: Duration.minutes(1),
          label: t.tableName,
        }),
    );
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'DynamoDB: ThrottledRequests (all tables)',
        left: ddbThrottleMetrics,
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Auth: auth.denied by reason',
        left: ['bad_token', 'bad_principal', 'clock_skew', 'expired'].map((reason) =>
          authDeniedByReason(reason).with({ label: reason }),
        ),
        width: 12,
        height: 6,
      }),
    );

    // ---- Alarms -----------------------------------------------------------

    // Alarm: ALB 5xx ratio > 1% over 5 min. MathExpression yields one
    // datapoint every 5 min (`period` above), so 1 evaluation period matches.
    const alarm5xxRatio = new cloudwatch.Alarm(this, 'Alb5xxRatioAlarm', {
      alarmName: `${this.stackName}-Alb5xxRatio`,
      metric: alb5xxRatio,
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: 'ALB 5xx ratio exceeded 1% over 5 minutes.',
    });
    alarm5xxRatio.addAlarmAction(snsAction);
    alarms.push(alarm5xxRatio);

    // Alarm: agent first-token p95 > 4000 ms over 10 min.
    const alarmFirstTokenP95 = new cloudwatch.Alarm(this, 'FirstTokenP95Alarm', {
      alarmName: `${this.stackName}-FirstTokenP95`,
      metric: firstTokenLatency('p95'),
      threshold: 4000,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 10,
      datapointsToAlarm: 10,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: 'Agent p95 first-token latency exceeded 4s for 10 consecutive minutes.',
    });
    alarmFirstTokenP95.addAlarmAction(snsAction);
    alarms.push(alarmFirstTokenP95);

    // Alarm: Bedrock throttles > 0 over 1 min.
    const alarmBedrockThrottle = new cloudwatch.Alarm(this, 'BedrockThrottleAlarm', {
      alarmName: `${this.stackName}-BedrockThrottle`,
      metric: bedrockThrottles,
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: 'At least one Bedrock throttle event in the last minute.',
    });
    alarmBedrockThrottle.addAlarmAction(snsAction);
    alarms.push(alarmBedrockThrottle);

    // Alarms: DDB ThrottledRequests per table > 0 over 1 min. One alarm per
    // table — operators want to know which table is hot.
    for (const [idx, t] of props.ddbTables.entries()) {
      const alarm = new cloudwatch.Alarm(this, `DdbThrottleAlarm${idx}`, {
        alarmName: `${this.stackName}-DdbThrottle-${t.node.id}`,
        metric: new cloudwatch.Metric({
          namespace: 'AWS/DynamoDB',
          metricName: 'ThrottledRequests',
          dimensionsMap: { TableName: t.tableName },
          statistic: 'Sum',
          period: Duration.minutes(1),
        }),
        threshold: 0,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: `DynamoDB ThrottledRequests on ${t.tableName} in the last minute.`,
      });
      alarm.addAlarmAction(snsAction);
      alarms.push(alarm);
    }

    // Alarm: `auth.denied` spike — sum across all reasons > 50 over 5 min.
    // We sum the per-reason metrics via MathExpression rather than emitting a
    // dimensionless `auth.denied` metric as well.
    const authDeniedAll = new cloudwatch.MathExpression({
      expression: 'bad_token + bad_principal + clock_skew + expired',
      label: 'auth.denied (all reasons)',
      period: Duration.minutes(5),
      usingMetrics: {
        bad_token: authDeniedByReason('bad_token'),
        bad_principal: authDeniedByReason('bad_principal'),
        clock_skew: authDeniedByReason('clock_skew'),
        expired: authDeniedByReason('expired'),
      },
    });
    const alarmAuthDenied = new cloudwatch.Alarm(this, 'AuthDeniedSpikeAlarm', {
      alarmName: `${this.stackName}-AuthDeniedSpike`,
      metric: authDeniedAll,
      threshold: 50,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: 'auth.denied sum exceeded 50 over 5 minutes.',
    });
    alarmAuthDenied.addAlarmAction(snsAction);
    alarms.push(alarmAuthDenied);

    this.alarms = alarms;

    // ---- Saved Log Insights queries --------------------------------------
    const queriesPath = path.resolve(__dirname, '..', 'observability', 'queries.json');
    const queriesFile = JSON.parse(fs.readFileSync(queriesPath, 'utf-8')) as SavedQueriesFile;
    for (const [i, q] of queriesFile.queries.entries()) {
      new logs.CfnQueryDefinition(this, `Query${i}`, {
        name: q.name,
        queryString: q.queryString,
        logGroupNames: [props.agentLogGroup.logGroupName, props.frontendLogGroup.logGroupName],
      });
    }

    // ---- cdk-nag: suppressions --------------------------------------------
    // SNS topic has `enforceSSL: true` (covers AwsSolutions-SNS3) and a CMK
    // master key (covers AwsSolutions-SNS2). No suppressions expected on
    // this stack's own resources.
    NagSuppressions.addStackSuppressions(this, [
      {
        id: 'AwsSolutions-CW5',
        reason:
          'The `agentic-streaming-pattern` dashboard is a read-only CloudWatch dashboard; widget-level IAM is not applicable. Access is controlled by the caller IAM on cloudwatch:GetDashboard.',
      },
    ]);

    // ---- Outputs ----------------------------------------------------------
    new CfnOutput(this, 'AlarmTopicArn', {
      value: alarmTopic.topicArn,
      description:
        'SNS topic ARN for all Agentic Streaming Pattern alarms. Subscribe manually (email, chatops, PagerDuty, etc).',
      exportName: 'AgenticStreamingPattern-Observability-AlarmTopicArn',
    });
    new CfnOutput(this, 'DashboardName', {
      value: dashboard.dashboardName,
      description: 'CloudWatch dashboard name',
      exportName: 'AgenticStreamingPattern-Observability-DashboardName',
    });

    // Props kept only for future wiring (service-level dimension widgets in
    // v2, e.g. ECS RunningTaskCount). Silence unused-binding lint.
    void props.agentService;
    void props.frontendService;
    void props.clusterName;

    Tags.of(this).add('app', 'AgenticStreamingPattern');
    Tags.of(this).add('stack', 'Observability');
  }
}
