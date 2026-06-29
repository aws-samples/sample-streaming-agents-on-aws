"""Unit tests for the Tier-1 retrieval tools in `config/tools.py`.

These cover the input-validation contract (Design §4.3) and a happy-path
DynamoDB roundtrip via moto. They're not a replacement for the Phase 10
smoke tests that exercise the real Bedrock path — they protect the
access-pattern contract so a customer retargeting the tools can rely on
consistent error messages.
"""

from __future__ import annotations

import os
from collections.abc import Iterator

import boto3
import pytest
from moto import mock_aws

from config import tools

_PATIENTS_TABLE = "asp-test-Patients"
_SYMPTOMS_TABLE = "asp-test-SymptomEntries"
_ACT_TABLE = "asp-test-ActScores"
_ENV_TABLE = "asp-test-EnvironmentalReadings"
_REGION_TABLE = "asp-test-PatientRegion"


@pytest.fixture
def tooled_env() -> Iterator[None]:
    os.environ["ASP_PATIENTS_TABLE"] = _PATIENTS_TABLE
    os.environ["ASP_SYMPTOM_ENTRIES_TABLE"] = _SYMPTOMS_TABLE
    os.environ["ASP_ACT_SCORES_TABLE"] = _ACT_TABLE
    os.environ["ASP_ENVIRONMENTAL_READINGS_TABLE"] = _ENV_TABLE
    os.environ["ASP_PATIENT_REGION_TABLE"] = _REGION_TABLE
    os.environ.setdefault("AWS_ACCESS_KEY_ID", "testing")
    os.environ.setdefault("AWS_SECRET_ACCESS_KEY", "testing")
    os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")
    with mock_aws():
        ddb = boto3.resource("dynamodb")
        ddb.create_table(
            TableName=_PATIENTS_TABLE,
            KeySchema=[{"AttributeName": "patient_id", "KeyType": "HASH"}],
            AttributeDefinitions=[{"AttributeName": "patient_id", "AttributeType": "S"}],
            BillingMode="PAY_PER_REQUEST",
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
            BillingMode="PAY_PER_REQUEST",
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
            BillingMode="PAY_PER_REQUEST",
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
            BillingMode="PAY_PER_REQUEST",
        )
        ddb.create_table(
            TableName=_REGION_TABLE,
            KeySchema=[{"AttributeName": "patient_id", "KeyType": "HASH"}],
            AttributeDefinitions=[{"AttributeName": "patient_id", "AttributeType": "S"}],
            BillingMode="PAY_PER_REQUEST",
        )
        # Force the LRU cache to re-resolve within the mock context.
        tools._reset_table_cache()
        _populate(ddb)
        yield
    tools._reset_table_cache()


def _populate(ddb: object) -> None:
    r = ddb  # type: ignore[assignment]
    # 3 patients across 2 regions, 3 instruments (ACT / cACT).
    r.Table(_PATIENTS_TABLE).put_item(  # type: ignore[attr-defined]
        Item={
            "patient_id": "P-0001",
            "age": 8,
            "sex": "F",
            "act_instrument": "cACT",
            "enrolled_at": "2024-01-01T00:00:00.000Z",
        },
    )
    r.Table(_PATIENTS_TABLE).put_item(  # type: ignore[attr-defined]
        Item={
            "patient_id": "P-0002",
            "age": 15,
            "sex": "M",
            "act_instrument": "ACT",
            "enrolled_at": "2024-02-01T00:00:00.000Z",
        },
    )
    r.Table(_PATIENTS_TABLE).put_item(  # type: ignore[attr-defined]
        Item={
            "patient_id": "P-0003",
            "age": 14,
            "sex": "F",
            "act_instrument": "ACT",
            "enrolled_at": "2024-03-01T00:00:00.000Z",
        },
    )
    r.Table(_REGION_TABLE).put_item(Item={"patient_id": "P-0001", "region_id": "R1"})  # type: ignore[attr-defined]
    r.Table(_REGION_TABLE).put_item(Item={"patient_id": "P-0002", "region_id": "R2"})  # type: ignore[attr-defined]
    r.Table(_REGION_TABLE).put_item(Item={"patient_id": "P-0003", "region_id": "R1"})  # type: ignore[attr-defined]

    # Symptom entries for P-0001 on 3 consecutive days.
    for day, ts in enumerate(
        [
            "2024-06-01T00:00:00.000Z",
            "2024-06-02T00:00:00.000Z",
            "2024-06-03T00:00:00.000Z",
        ],
    ):
        r.Table(_SYMPTOMS_TABLE).put_item(  # type: ignore[attr-defined]
            Item={
                "patient_id": "P-0001",
                "recorded_at": ts,
                "day_index": day,
                "rescue_puffs": day,
            },
        )
        r.Table(_ACT_TABLE).put_item(  # type: ignore[attr-defined]
            Item={
                "patient_id": "P-0001",
                "computed_at": ts,
                "instrument": "cACT",
                "total": 20 - day,
                "classification": "controlled",
            },
        )

    r.Table(_ENV_TABLE).put_item(  # type: ignore[attr-defined]
        Item={
            "region_id": "R1",
            "recorded_at": "2024-06-01T00:00:00.000Z",
            "aqi": 42,
            "pollen_index": 3,
            "humidity": 60,
        },
    )


def test_get_patient_happy_path(tooled_env: None) -> None:
    row = tools.get_patient("P-0001")
    assert row["patient_id"] == "P-0001"
    assert row["age"] == 8
    assert row["act_instrument"] == "cACT"


def test_get_patient_malformed_id_raises(tooled_env: None) -> None:
    with pytest.raises(ValueError, match="P-NNNN"):
        tools.get_patient("PP-001")
    with pytest.raises(ValueError, match="P-NNNN"):
        tools.get_patient("P-1")


def test_get_patient_not_found_raises(tooled_env: None) -> None:
    with pytest.raises(ValueError, match="not found"):
        tools.get_patient("P-9999")


def test_list_patients_no_filters(tooled_env: None) -> None:
    rows = tools.list_patients()
    assert len(rows) == 3


def test_list_patients_age_filter(tooled_env: None) -> None:
    rows = tools.list_patients({"age_min": 12})
    assert {r["patient_id"] for r in rows} == {"P-0002", "P-0003"}


def test_list_patients_instrument_filter(tooled_env: None) -> None:
    rows = tools.list_patients({"act_instrument": "cACT"})
    assert len(rows) == 1
    assert rows[0]["patient_id"] == "P-0001"


def test_list_patients_region_filter(tooled_env: None) -> None:
    rows = tools.list_patients({"region_id": "R1"})
    ids = {r["patient_id"] for r in rows}
    assert ids == {"P-0001", "P-0003"}


def test_list_patients_invalid_sex_raises(tooled_env: None) -> None:
    with pytest.raises(ValueError, match="sex"):
        tools.list_patients({"sex": "X"})


def test_get_symptom_entries_range(tooled_env: None) -> None:
    rows = tools.get_symptom_entries(
        "P-0001",
        "2024-06-01T00:00:00.000Z",
        "2024-06-02T23:59:59.999Z",
    )
    assert len(rows) == 2
    assert rows[0]["day_index"] == 0
    assert rows[-1]["day_index"] == 1


def test_get_symptom_entries_bad_date_raises(tooled_env: None) -> None:
    with pytest.raises(ValueError, match="ISO-8601"):
        tools.get_symptom_entries("P-0001", "not-a-date", "2024-06-02T00:00:00.000Z")


def test_get_symptom_entries_window_exceeds_365(tooled_env: None) -> None:
    with pytest.raises(ValueError, match="exceeds max"):
        tools.get_symptom_entries(
            "P-0001",
            "2020-01-01T00:00:00.000Z",
            "2024-06-02T00:00:00.000Z",
        )


def test_get_act_scores_ordered(tooled_env: None) -> None:
    rows = tools.get_act_scores(
        "P-0001",
        "2024-06-01T00:00:00.000Z",
        "2024-06-03T00:00:00.000Z",
    )
    assert len(rows) == 3
    assert [r["total"] for r in rows] == [20, 19, 18]  # ASC by computed_at


def test_get_environmental_happy_path(tooled_env: None) -> None:
    rows = tools.get_environmental(
        "R1",
        "2024-06-01T00:00:00.000Z",
        "2024-06-02T00:00:00.000Z",
    )
    assert len(rows) == 1
    assert rows[0]["aqi"] == 42


def test_get_environmental_bad_region_raises(tooled_env: None) -> None:
    with pytest.raises(ValueError, match="R<digits>"):
        tools.get_environmental(
            "us-east-1",
            "2024-06-01T00:00:00.000Z",
            "2024-06-02T00:00:00.000Z",
        )


def test_get_cohort_by_age_and_instrument(tooled_env: None) -> None:
    rows = tools.get_cohort((12, 18), "ACT")
    ids = {r["patient_id"] for r in rows}
    assert ids == {"P-0002", "P-0003"}


def test_get_cohort_invalid_age_range(tooled_env: None) -> None:
    with pytest.raises(ValueError, match="age_range"):
        tools.get_cohort((20, 10), "ACT")


def test_get_cohort_invalid_instrument(tooled_env: None) -> None:
    with pytest.raises(ValueError, match="instrument"):
        tools.get_cohort((12, 18), "FEV1")


def test_missing_env_var_fails_fast(tooled_env: None) -> None:
    del os.environ["ASP_PATIENTS_TABLE"]
    tools._reset_table_cache()
    with pytest.raises(RuntimeError, match="ASP_PATIENTS_TABLE"):
        tools.get_patient("P-0001")
    # Put it back for subsequent tests.
    os.environ["ASP_PATIENTS_TABLE"] = _PATIENTS_TABLE
