import { describe, it, expect, beforeAll } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import { Aspects, aws_kms as kms } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { DataStack } from '../lib/data-stack';
import { getDomainTables } from '../config/tables';

/**
 * Unit tests for DataStack (Tasks 2.1 + 2.2 + 2.4).
 *
 * Protects:
 *  - Generic Sessions + Messages tables exist with the right key schema and
 *    TTL attribute (R4.1–R4.4).
 *  - Every table has PITR + CustomerManaged SSE (R6.3).
 *  - Seeder lambda role has zero `Resource: "*"` on DynamoDB actions (R6.6).
 *  - Demo tables from config/tables.ts are all created.
 */
describe('DataStack', () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App({
      context: { '@aws-cdk/aws-ec2:restrictDefaultSecurityGroup': true },
    });
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: false }));
    // Create a stand-alone key stack so DataStack isn't entangled with
    // NetworkStack in tests — we only care about the DynamoDB surface here.
    const keyStack = new cdk.Stack(app, 'Key', {
      env: { account: '111122223333', region: 'ap-southeast-1' },
    });
    const key = new kms.Key(keyStack, 'TestKey', { enableKeyRotation: true });

    const stack = new DataStack(app, 'AgenticStreamingPattern-Data', {
      env: { account: '111122223333', region: 'ap-southeast-1' },
      encryptionKey: key,
    });
    template = Template.fromStack(stack);
  });

  it('provisions Sessions + Messages + all domain tables (on-demand + PITR + SSE-CMK)', () => {
    const domainSpecs = getDomainTables();
    const expectedTableCount = 2 + domainSpecs.length;
    template.resourceCountIs('AWS::DynamoDB::Table', expectedTableCount);

    // Every table must have PITR on, CustomerManaged SSE, on-demand billing.
    template.allResourcesProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      SSESpecification: {
        SSEEnabled: true,
        SSEType: 'KMS',
        KMSMasterKeyId: Match.anyValue(),
      },
    });
  });

  it('Sessions table carries TTL + by_user GSI', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: [Match.objectLike({ AttributeName: 'session_id', KeyType: 'HASH' })],
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({
          IndexName: 'by_user',
          KeySchema: [
            Match.objectLike({ AttributeName: 'user_id', KeyType: 'HASH' }),
            Match.objectLike({ AttributeName: 'created_at', KeyType: 'RANGE' }),
          ],
        }),
      ]),
    });
  });

  it('Messages table has (session_id, created_at) composite key and TTL', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: [
        Match.objectLike({ AttributeName: 'session_id', KeyType: 'HASH' }),
        Match.objectLike({ AttributeName: 'created_at', KeyType: 'RANGE' }),
      ],
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
    });
  });

  it('EnvironmentalReadings table has the by_date GSI', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({
          IndexName: 'by_date',
          KeySchema: [
            Match.objectLike({ AttributeName: 'recorded_at_bucket', KeyType: 'HASH' }),
            Match.objectLike({ AttributeName: 'region_id', KeyType: 'RANGE' }),
          ],
        }),
      ]),
    });
  });

  it('seeder lambda role has no `Resource: "*"` on DynamoDB actions (R6.6)', () => {
    const policies = template.findResources('AWS::IAM::Policy');
    for (const policy of Object.values(policies)) {
      const doc = (policy as { Properties: Record<string, unknown> }).Properties.PolicyDocument as
        | { Statement?: Array<Record<string, unknown>> }
        | undefined;
      for (const stmt of doc?.Statement ?? []) {
        const actions = stmt.Action as string | string[];
        const actionArr = Array.isArray(actions) ? actions : [actions];
        const touchesDynamo = actionArr.some(
          (a) => typeof a === 'string' && a.startsWith('dynamodb:'),
        );
        if (!touchesDynamo) continue;
        const resource = stmt.Resource;
        // Allow literal "*" only if it's paired with a service condition — which
        // our seeder role never uses. Simpler rule: DDB statements must not
        // have a bare "*" resource anywhere in the (possibly array) value.
        const resourceStr = JSON.stringify(resource);
        expect(
          resourceStr,
          `DDB statement ${JSON.stringify(stmt)} has wildcard resource`,
        ).not.toMatch(/"\*"/);
      }
    }
  });

  it('exports SessionsTableName / MessagesTableName / DomainTableIds', () => {
    const outputs = template.toJSON().Outputs ?? {};
    const exportNames = Object.values(outputs).map(
      (o: unknown) => (o as { Export?: { Name?: string } }).Export?.Name,
    );
    for (const name of [
      'AgenticStreamingPattern-Data-SessionsTableName',
      'AgenticStreamingPattern-Data-MessagesTableName',
      'AgenticStreamingPattern-Data-DomainTableIds',
    ]) {
      expect(exportNames, `missing export ${name}`).toContain(name);
    }
  });

  it('provides a seeder custom resource + provider + lambda', () => {
    // Seeder lambda + provider framework lambdas (2) = 3 lambdas.
    const fns = template.findResources('AWS::Lambda::Function');
    expect(Object.keys(fns).length).toBeGreaterThanOrEqual(1);
    template.resourceCountIs('AWS::CloudFormation::CustomResource', 1);
  });
});

describe('config/tables.ts contract (Task 2.3)', () => {
  it('returns at least the five healthcare demo tables', () => {
    const specs = getDomainTables();
    const ids = specs.map((s) => s.id).sort();
    expect(ids).toEqual(
      ['ActScores', 'EnvironmentalReadings', 'PatientRegion', 'Patients', 'SymptomEntries'].sort(),
    );
  });

  it('every spec has a string partition key name', () => {
    for (const spec of getDomainTables()) {
      expect(typeof spec.partitionKey.name).toBe('string');
      expect(spec.partitionKey.name.length).toBeGreaterThan(0);
    }
  });
});
