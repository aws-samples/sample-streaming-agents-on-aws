# Customization

The pattern is generic about the boring bits and specific about your domain. This page makes the split concrete and walks through a retarget.

## 1. What the pattern is generic about

These are yours for free; you never need to touch them.

- **Streaming transport** — SSE from the agent, proxied through the BFF, consumed by `EventSource` with auto-reconnect and a chunked-HTTP fallback flag.
- **Session + message persistence** — `Sessions` and `Messages` tables with idempotent writes, TTL, and context hydration (last 20 messages on every turn).
- **Auth boundary** — Cognito OIDC on the user edge; HMAC + signed JWS on BFF → agent; constant-time verification; ±60s replay window.
- **Infrastructure** — VPC + endpoints, ALB, ECS cluster, ECR, KMS, Secrets Manager, CloudWatch dashboards and alarms. One `cdk deploy`.
- **Observability** — structured JSON logs with `req_id` and `session_id`, EMF metrics for first-token latency, tokens in/out, tool-call volume, throttles, and auth denials.
- **Security baseline** — private subnets, scoped IAM, container hardening, cdk-nag. See [`SECURITY.md`](./SECURITY.md).

## 2. What you customize

Three files, in order of how often you will touch them.

### 2.1 `backend/config/prompts/system.md` — the persona

Plain markdown. Persona, tone, scope, guard rails. This is where you tell the agent what tools exist and how to sequence them. See the healthcare demo prompt in place for a worked example; it is the kind of length we recommend (~80–120 lines — explicit about tool discipline, tool budget, and output style).

### 2.2 `backend/config/tools.py` — the tools

Python module. Every top-level `@tool`-decorated function is registered with Strands at agent startup. The split in the healthcare demo is the pattern we recommend:

- **Tier-1 retrieval tools** — read from DynamoDB with tight input validation. Key helpers: `Key(pk).eq(...)` + `KeyCondition` on range keys; hard `Limit=` on any scan-shaped query; convert `Decimal` to int/float before returning so Strands' serializer doesn't choke.
- **Tier-2 analytics tools** — thin proxies into `backend/app/analytics.py`. Keep the math in one place; the tool module is just a façade.

`backend/app/analytics.py` itself is part of the pattern — it uses numpy / scipy / statsmodels and has unit + property tests. Extend it rather than reimplement.

### 2.3 `infra/config/tables.ts` — the domain tables (optional)

TypeScript module exporting `getDomainTables(): DomainTableSpec[]`. Only needed if you add or remove domain tables. `DataStack` consumes this and applies the shared security baseline (on-demand, PITR, SSE-KMS, optional TTL attribute) to every returned table. `AgentStack` then scopes the agent task role to exactly those ARNs.

## 3. Worked example — retarget to e-commerce order triage

Imagine you're building an agent that answers support questions like _"Why is order 4811 late?"_ over your own DynamoDB order store. Here's what changes.

### 3.1 Swap the tables

```diff
 // infra/config/tables.ts
 export function getDomainTables(): DomainTableSpec[] {
   return [
-    { id: 'Patients', name: 'Patients',
-      partitionKey: { name: 'patient_id', type: AttributeType.STRING } },
-    { id: 'SymptomEntries', name: 'SymptomEntries',
-      partitionKey: { name: 'patient_id', type: AttributeType.STRING },
-      sortKey: { name: 'recorded_at', type: AttributeType.STRING } },
-    // ...three more healthcare tables...
+    { id: 'Orders', name: 'Orders',
+      partitionKey: { name: 'order_id', type: AttributeType.STRING } },
+    { id: 'OrderEvents', name: 'OrderEvents',
+      partitionKey: { name: 'order_id', type: AttributeType.STRING },
+      sortKey: { name: 'occurred_at', type: AttributeType.STRING } },
+    { id: 'Customers', name: 'Customers',
+      partitionKey: { name: 'customer_id', type: AttributeType.STRING } },
   ];
 }
```

### 3.2 Swap the tools

```diff
 # backend/config/tools.py
+from strands import tool
+
+@tool
+def get_order(order_id: str) -> dict:
+    """Return an order row by order_id (format ORD-######)."""
+    _validate_order_id(order_id)
+    resp = _table('ASP_ORDERS_TABLE').get_item(Key={'order_id': order_id})
+    item = resp.get('Item')
+    if item is None:
+        raise ValueError(f'order not found: {order_id}')
+    return _decode(item)
+
+@tool
+def get_order_events(order_id: str, from_date: str, to_date: str) -> list[dict]:
+    """Return order lifecycle events in window [from_date, to_date]."""
+    _validate_order_id(order_id)
+    fd, td = _validate_window(from_date, to_date)
+    resp = _table('ASP_ORDER_EVENTS_TABLE').query(
+        KeyConditionExpression=Key('order_id').eq(order_id)
+            & Key('occurred_at').between(fd, td),
+        Limit=_QUERY_HARD_LIMIT,
+    )
+    return [_decode(it) for it in resp.get('Items', [])]
```

The Tier-2 analytics tools (`compute_trend`, `compute_summary_stats`, `compare_windows`, `correlate`, `detect_outliers`, `cohort_percentiles`) stay as-is — they're generic over any numeric series, so _"is this customer's order cycle time trending up?"_ works with the same `compute_trend` call the healthcare demo uses for ACT scores.

### 3.3 Update the task-role env names

`infra/lib/agent-stack.ts` exposes domain tables to the container via env vars named `ASP_<ID>_TABLE`. For the demo it ships with `ASP_PATIENTS_TABLE`, `ASP_SYMPTOM_ENTRIES_TABLE`, etc. Mirror the change there:

```diff
 environment: {
-  ASP_PATIENTS_TABLE:      this._domainTableName(props.domainTables, 'Patients'),
-  ASP_SYMPTOM_ENTRIES_TABLE: this._domainTableName(props.domainTables, 'SymptomEntries'),
-  // ...
+  ASP_ORDERS_TABLE:        this._domainTableName(props.domainTables, 'Orders'),
+  ASP_ORDER_EVENTS_TABLE:  this._domainTableName(props.domainTables, 'OrderEvents'),
+  ASP_CUSTOMERS_TABLE:     this._domainTableName(props.domainTables, 'Customers'),
 },
```

The task role's DDB statement is already generic — it iterates over `props.domainTables` — so you do not touch IAM. That's the scoped-ARN wiring the pattern is designed to do for you.

### 3.4 Swap the system prompt

Write a new `backend/config/prompts/system.md` that describes the triage persona, names the tools, and states the tool-discipline rule (compute via tools, never arithmetic yourself). Keep the tool-call budget guidance; 12 calls per turn is a reasonable ceiling for most domains.

### 3.5 Redeploy

```bash
cd infra
cdk deploy --all -c asp:appDomain=triage.example.com -c asp:seedVersion=v2
```

Total work for a competent engineer: under two hours. The heavy lifting is writing the tools and the prompt — everything else is already solved.

## 4. Adding domain tables after the fact

Edit `infra/config/tables.ts`, add a new `DomainTableSpec`, and redeploy. Three things to know:

1. **IAM is wired for you.** `AgentStack` collects every table from `DataStack.domainTables` into a single DynamoDB statement with exact-ARN resources. A new table gets scoped access on the next deploy with no IAM changes.
2. **The seeder only writes to the 5 demo tables.** If you're adding tables that need data, either extend `scripts/seed_ddb.py` and bump `asp:seedVersion`, or (more commonly) point at your existing data loader and skip the seeder entirely.
3. **Bump `asp:seedVersion`** on any redeploy where the seeder logic changed. The custom resource uses the seed-version string as a `ForceUpdateKey`; without a bump, CFN sees no property diff and skips the seeder.

## 5. Adding analytics tools

`backend/app/analytics.py` holds the numerical code. Add new functions there — not in `config/tools.py` — so the analytics tier stays unit-tested and generic.

Pattern:

```python
# backend/app/analytics.py
from dataclasses import dataclass

@dataclass(frozen=True)
class MedianAbsoluteDeviationResult:
    mad: float
    median: float
    n: int

def median_absolute_deviation(series: list[float]) -> MedianAbsoluteDeviationResult:
    """MAD — robust spread estimator. Finite inputs only."""
    if not series:
        raise ValueError("series must be non-empty")
    arr = np.asarray(series, dtype=float)
    if not np.all(np.isfinite(arr)):
        raise ValueError("series must be finite")
    med = float(np.median(arr))
    mad = float(np.median(np.abs(arr - med)))
    return MedianAbsoluteDeviationResult(mad=mad, median=med, n=arr.size)
```

Then expose it through `backend/config/tools.py`:

```python
from app.analytics import median_absolute_deviation as _mad

@tool
def median_absolute_deviation(series: list[float]) -> dict:
    """Robust spread estimator (median of absolute deviations from median)."""
    return asdict(_mad(series))
```

Write unit tests in `backend/tests/` against `app.analytics` — the tool layer is just a thin façade and generally doesn't need its own test.

## 6. RAG v2 add-on — Bedrock Knowledge Bases

RAG is not in v1 because the pattern's idle-cost story depends on on-demand primitives only. When you need it, Bedrock Knowledge Bases is the recommended add-on (zero idle cost; pay per query + S3 + embed tokens) — see the proposal's §13 RAG comparison for the reasoning.

Shape of the add-on:

1. Create a Knowledge Base in the Bedrock console (or add a CDK construct from `@cdklabs/generative-ai-cdk-constructs`). Point it at an S3 bucket you seed.
2. Add a tool:

   ```python
   # backend/config/tools.py
   import os
   from strands import tool

   _kb_client = boto3.client('bedrock-agent-runtime')

   @tool
   def kb_query(query: str) -> dict:
       """Retrieve top-k passages from the knowledge base for the given query."""
       resp = _kb_client.retrieve(
           knowledgeBaseId=os.environ['ASP_KB_ID'],
           retrievalQuery={'text': query},
           retrievalConfiguration={'vectorSearchConfiguration': {'numberOfResults': 5}},
       )
       return {'results': [
           {'text': r['content']['text'], 'score': r.get('score'), 'source': r.get('location')}
           for r in resp.get('retrievalResults', [])
       ]}
   ```

3. Extend the agent task role with one scoped statement:

   ```typescript
   taskRole.addToPrincipalPolicy(
     new iam.PolicyStatement({
       sid: "KnowledgeBaseRetrieveOnly",
       actions: ["bedrock:Retrieve"],
       resources: [
         `arn:${Aws.PARTITION}:bedrock:${this.region}:${this.account}:knowledge-base/${kbId}`,
       ],
     }),
   );
   ```

4. Inject the KB id as `ASP_KB_ID` on the task definition.

That's it. The system prompt should gain one bullet telling the agent when to call `kb_query` and when to stick to structured tools.

For a hybrid-search or custom-retrieval ceiling, OpenSearch Serverless is the escape hatch, but it has a ~\$700/month idle floor. Start with Knowledge Bases and upgrade only if you hit a ceiling.
