/**
 * Domain DynamoDB table definitions — the "two files to change" contract.
 *
 * Customers retargeting the pattern to a new use case edit THIS file to add /
 * remove / modify their domain tables. `DataStack` calls `getDomainTables` and
 * provisions every returned table with the same security baseline (on-demand
 * billing, PITR, SSE-KMS, TTL attribute if declared) and exposes them on the
 * stack so the agent task role can be scoped to their ARNs in Phase 7.
 *
 * Generic tables (Sessions, Messages) are provisioned directly in DataStack
 * and are NOT returned here — this file is strictly for domain-specific
 * tables.
 *
 * Design refs: §3.4 (config contract), §4.2 (demo tables), §9.3 (healthcare
 * domain tables).
 */
import { AttributeType } from 'aws-cdk-lib/aws-dynamodb';

/**
 * Declarative table spec. `DataStack` translates this into
 * `aws-cdk-lib/aws-dynamodb` `Table` constructs with the shared security
 * baseline applied. Keeping the contract declarative means a customer can
 * swap domains without touching CDK imports or stack internals.
 */
export interface DomainTableSpec {
  /** Stable id used as the CFN logical id suffix and as the lookup key. */
  readonly id: string;
  /** Friendly name exposed in stack outputs. */
  readonly name: string;
  readonly partitionKey: { name: string; type: AttributeType };
  readonly sortKey?: { name: string; type: AttributeType };
  /** GSIs are optional; most demo tables don't need one. */
  readonly globalSecondaryIndexes?: Array<{
    indexName: string;
    partitionKey: { name: string; type: AttributeType };
    sortKey?: { name: string; type: AttributeType };
  }>;
}

/**
 * Healthcare demo tables — Pediatric Asthma Symptom Tracking.
 *
 * Customers replacing this with their own domain edit this file in place.
 * Design §9.3 lists the five tables and their access patterns.
 */
export function getDomainTables(): DomainTableSpec[] {
  return [
    {
      id: 'Patients',
      name: 'Patients',
      partitionKey: { name: 'patient_id', type: AttributeType.STRING },
    },
    {
      id: 'SymptomEntries',
      name: 'SymptomEntries',
      partitionKey: { name: 'patient_id', type: AttributeType.STRING },
      sortKey: { name: 'recorded_at', type: AttributeType.STRING },
    },
    {
      id: 'ActScores',
      name: 'ActScores',
      partitionKey: { name: 'patient_id', type: AttributeType.STRING },
      sortKey: { name: 'computed_at', type: AttributeType.STRING },
    },
    {
      id: 'EnvironmentalReadings',
      name: 'EnvironmentalReadings',
      partitionKey: { name: 'region_id', type: AttributeType.STRING },
      sortKey: { name: 'recorded_at', type: AttributeType.STRING },
      globalSecondaryIndexes: [
        {
          indexName: 'by_date',
          partitionKey: { name: 'recorded_at_bucket', type: AttributeType.STRING },
          sortKey: { name: 'region_id', type: AttributeType.STRING },
        },
      ],
    },
    {
      id: 'PatientRegion',
      name: 'PatientRegion',
      partitionKey: { name: 'patient_id', type: AttributeType.STRING },
    },
  ];
}
