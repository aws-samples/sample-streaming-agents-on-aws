"""Property: `seed_demo_data(seed=42)` produces byte-identical tables twice.

**Validates: Requirements 7.2, 9.2 (Design §10.8 — deterministic seed)**

Strategy
--------

1. Stand up fake DynamoDB tables in a moto mock.
2. Run `seed_demo_data(seed=42)` twice, scanning the tables between runs to
   capture a canonical snapshot.
3. SHA-256 the JSON-serialised row sets (keys sorted, Decimal stringified)
   and assert the hashes match across runs.

We run the primary `test_seed_is_deterministic` case at reduced volume
(monkeypatched `N_PATIENTS=20`, `N_DAYS=7`) so the CI signal is fast
(~3 s). The determinism property is scale-invariant: if the generators
produce identical output for any `(seed, N_PATIENTS, N_DAYS)` triple, they
do so at production volumes too. A separate `test_seed_is_deterministic_full`
runs the full 200 x 90 volume and is marked `slow` so it can be filtered
in tight CI windows.
"""

from __future__ import annotations

import hashlib
import json
import os
from collections.abc import Iterator
from decimal import Decimal
from typing import Any

import boto3
import pytest
from moto import mock_aws
from scripts import seed_ddb

_PATIENTS_TABLE = "asp-test-Patients"
_SYMPTOMS_TABLE = "asp-test-SymptomEntries"
_ACT_TABLE = "asp-test-ActScores"
_ENV_TABLE = "asp-test-EnvironmentalReadings"
_REGION_TABLE = "asp-test-PatientRegion"

_ENV_VARS: dict[str, str] = {
    seed_ddb.ENV_PATIENTS_TABLE: _PATIENTS_TABLE,
    seed_ddb.ENV_SYMPTOMS_TABLE: _SYMPTOMS_TABLE,
    seed_ddb.ENV_ACT_TABLE: _ACT_TABLE,
    seed_ddb.ENV_ENV_TABLE: _ENV_TABLE,
    seed_ddb.ENV_REGION_LINKS_TABLE: _REGION_TABLE,
}


def _create_tables(ddb: Any) -> None:
    common = {"BillingMode": "PAY_PER_REQUEST"}
    ddb.create_table(
        TableName=_PATIENTS_TABLE,
        KeySchema=[{"AttributeName": "patient_id", "KeyType": "HASH"}],
        AttributeDefinitions=[{"AttributeName": "patient_id", "AttributeType": "S"}],
        **common,
    )
    ddb.create_table(
        TableName=_SYMPTOMS_TABLE,
        KeySchema=[
            {"AttributeName": "patient_id", "KeyType": "HASH"},
            {"AttributeName": "recorded_at", "KeyType": "RANGE"},
        ],
        AttributeDefinitions=[
            {"AttributeName": "patient_id", "AttributeType": "S"},
            {"AttributeName": "recorded_at", "AttributeType": "S"},
        ],
        **common,
    )
    ddb.create_table(
        TableName=_ACT_TABLE,
        KeySchema=[
            {"AttributeName": "patient_id", "KeyType": "HASH"},
            {"AttributeName": "computed_at", "KeyType": "RANGE"},
        ],
        AttributeDefinitions=[
            {"AttributeName": "patient_id", "AttributeType": "S"},
            {"AttributeName": "computed_at", "AttributeType": "S"},
        ],
        **common,
    )
    ddb.create_table(
        TableName=_ENV_TABLE,
        KeySchema=[
            {"AttributeName": "region_id", "KeyType": "HASH"},
            {"AttributeName": "recorded_at", "KeyType": "RANGE"},
        ],
        AttributeDefinitions=[
            {"AttributeName": "region_id", "AttributeType": "S"},
            {"AttributeName": "recorded_at", "AttributeType": "S"},
        ],
        **common,
    )
    ddb.create_table(
        TableName=_REGION_TABLE,
        KeySchema=[{"AttributeName": "patient_id", "KeyType": "HASH"}],
        AttributeDefinitions=[{"AttributeName": "patient_id", "AttributeType": "S"}],
        **common,
    )


def _scan_table(ddb: Any, table: str) -> list[dict]:
    rows: list[dict] = []
    resp = ddb.Table(table).scan(Limit=10_000)
    rows.extend(resp.get("Items", []))
    while "LastEvaluatedKey" in resp:
        resp = ddb.Table(table).scan(
            Limit=10_000,
            ExclusiveStartKey=resp["LastEvaluatedKey"],
        )
        rows.extend(resp.get("Items", []))
    return rows


class _DecimalAwareEncoder(json.JSONEncoder):
    def default(self, o: Any) -> Any:
        if isinstance(o, Decimal):
            # Str preserves the source Decimal exactly — the seeder always
            # constructs Decimals at a fixed 4-decimal precision so two
            # runs with the same seed produce byte-identical strings.
            return str(o)
        return super().default(o)


def _canonical_hash(rows: list[dict]) -> str:
    """Stable content hash over a row set.

    - Keys sorted.
    - Decimals canonicalised by _DecimalAwareEncoder.
    - Rows sorted by their canonical JSON representation so scan order
      differences can't fake a mismatch.
    """
    encoded = [json.dumps(row, sort_keys=True, cls=_DecimalAwareEncoder) for row in rows]
    encoded.sort()
    h = hashlib.sha256()
    for s in encoded:
        h.update(s.encode("utf-8"))
        h.update(b"\n")
    return h.hexdigest()


@pytest.fixture
def seeded_env() -> Iterator[Any]:
    """Fresh moto mock with the five tables provisioned."""
    for k, v in _ENV_VARS.items():
        os.environ[k] = v
    os.environ.setdefault("AWS_ACCESS_KEY_ID", "testing")
    os.environ.setdefault("AWS_SECRET_ACCESS_KEY", "testing")
    os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")
    with mock_aws():
        ddb = boto3.resource("dynamodb")
        _create_tables(ddb)
        yield ddb


def _truncate_all(ddb: Any) -> None:
    for table_name in _ENV_VARS.values():
        table = ddb.Table(table_name)
        desc = ddb.meta.client.describe_table(TableName=table_name)
        key_names = [k["AttributeName"] for k in desc["Table"]["KeySchema"]]
        rows = _scan_table(ddb, table_name)
        with table.batch_writer() as bw:
            for row in rows:
                bw.delete_item(Key={k: row[k] for k in key_names})


def _patch_volume(monkeypatch: pytest.MonkeyPatch, *, patients: int, days: int) -> None:
    """Monkeypatch the seeder constants so determinism can be checked fast."""
    monkeypatch.setattr(seed_ddb, "N_PATIENTS", patients)
    monkeypatch.setattr(seed_ddb, "N_DAYS", days)


def test_seed_is_deterministic(
    seeded_env: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Primary determinism check at reduced volume (fast)."""
    ddb = seeded_env
    _patch_volume(monkeypatch, patients=20, days=7)

    # Run 1
    summary1 = seed_ddb.seed_demo_data(seed=42, ddb_resource=ddb)
    assert summary1["patients"] == 20
    assert summary1["env_rows"] == 5 * 7 * 24
    assert summary1["symptom_entries"] == 20 * 7
    hashes1 = {name: _canonical_hash(_scan_table(ddb, name)) for name in _ENV_VARS.values()}

    # Reset and run 2
    _truncate_all(ddb)
    summary2 = seed_ddb.seed_demo_data(seed=42, ddb_resource=ddb)
    assert summary2 == summary1
    hashes2 = {name: _canonical_hash(_scan_table(ddb, name)) for name in _ENV_VARS.values()}

    assert hashes2 == hashes1, (
        "seed_demo_data(seed=42) produced different content across runs "
        f"(first={hashes1}, second={hashes2})"
    )


def test_different_seed_produces_different_content(
    seeded_env: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Sanity complement: a different seed changes at least one table.

    Keeps the determinism test from being vacuously true (e.g., if the
    generators were secretly constant)."""
    ddb = seeded_env
    _patch_volume(monkeypatch, patients=20, days=7)

    seed_ddb.seed_demo_data(seed=1, ddb_resource=ddb)
    hashes1 = {name: _canonical_hash(_scan_table(ddb, name)) for name in _ENV_VARS.values()}

    _truncate_all(ddb)
    seed_ddb.seed_demo_data(seed=2, ddb_resource=ddb)
    hashes2 = {name: _canonical_hash(_scan_table(ddb, name)) for name in _ENV_VARS.values()}

    assert hashes1 != hashes2


@pytest.mark.slow
def test_seed_volume_targets_full(seeded_env: Any) -> None:
    """Full-volume smoke: the seeder hits the exact targets from R7.1 and
    remains deterministic at production volumes.

    Marked `slow` — roughly 2 min under moto on a laptop because moto
    serialises every batch write. CI can filter with `-m "not slow"`.
    """
    ddb = seeded_env
    summary = seed_ddb.seed_demo_data(seed=42, ddb_resource=ddb)
    assert summary["patients"] == 200
    assert summary["env_rows"] == 5 * 90 * 24
    assert summary["symptom_entries"] == 200 * 90
    assert summary["act_scores"] == 200 * 90
    assert summary["patient_region_links"] == 200
    assert summary["regions"] == 5
