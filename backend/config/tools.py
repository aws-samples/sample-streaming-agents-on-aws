"""Demo-domain tools (healthcare / pediatric asthma).

Customers retarget the pattern by editing this file (and
`config/prompts/system.md`). Every top-level function decorated with
`@tool` below is registered with the Strands agent at startup.

### Tier-1 (retrieval) tools

Read domain rows from DynamoDB. Implementations follow three rules:

1. Validate inputs tightly (Design §4.3). `patient_id` must match
   `^P-\\d{4}$`; ISO-8601 dates must parse; query windows must be
   non-empty and ≤ 365 days. A malformed argument raises `ValueError`
   with a clear message the LLM can read and correct.
2. Use access patterns that scale — `Query` with `KeyConditionExpression`
   on primary keys, not `Scan`. The two places that do use `Scan`
   (`list_patients`, `get_cohort`) carry a hard `Limit=500` so a
   runaway cannot blow out the turn budget.
3. Resolve table names from environment variables set by the Phase 7
   task definition. Missing env vars fail loudly at first use rather
   than silently returning `None` or writing to the wrong table.

### Tier-2 (analytics) tools

Thin proxies into `app.analytics`. Production-ready since Phase 4 —
Phase 4's analytics unit tests exercise them directly.
"""

from __future__ import annotations

import os
import re
from dataclasses import asdict
from datetime import datetime
from decimal import Decimal
from functools import lru_cache
from typing import TYPE_CHECKING, Any, cast

import boto3
from boto3.dynamodb.conditions import Attr, Key

from app.analytics import (
    cohort_percentiles as _cohort_percentiles,
)
from app.analytics import (
    compare_windows as _compare_windows,
)
from app.analytics import (
    compute_summary_stats as _compute_summary_stats,
)
from app.analytics import (
    compute_trend as _compute_trend,
)
from app.analytics import (
    correlate as _correlate,
)
from app.analytics import (
    detect_outliers as _detect_outliers,
)

if TYPE_CHECKING:  # pragma: no cover — import-only typing
    from mypy_boto3_dynamodb.service_resource import Table
else:
    Table = Any  # runtime alias

# Strands' @tool decorator is the supported marker. It attaches a
# `tool_spec` attribute that `agent.load_tools()` recognizes. If Strands
# is ever unavailable we fall back to a local marker; tools still work
# for test purposes.
try:
    from strands import tool  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover — only hit if Strands is missing

    def tool(fn: Any) -> Any:  # type: ignore[misc]
        fn._is_tool = True
        return fn


# --------------------------------------------------------------------------- #
# Validation helpers                                                          #
# --------------------------------------------------------------------------- #

_PATIENT_ID_RE = re.compile(r"^P-\d{4}$")
_REGION_ID_RE = re.compile(r"^R\d{1,3}$")
_MAX_WINDOW_DAYS = 365
_SCAN_HARD_LIMIT = 500
_QUERY_HARD_LIMIT = 1000
_ENV_QUERY_LIMIT = 8760  # 1 year hourly


def _validate_patient_id(patient_id: str) -> str:
    if not isinstance(patient_id, str) or not _PATIENT_ID_RE.match(patient_id):
        raise ValueError(
            f"patient_id {patient_id!r} must match pattern P-NNNN (e.g. P-0042)",
        )
    return patient_id


def _validate_region_id(region_id: str) -> str:
    if not isinstance(region_id, str) or not _REGION_ID_RE.match(region_id):
        raise ValueError(
            f"region_id {region_id!r} must match pattern R<digits> (e.g. R3)",
        )
    return region_id


def _validate_iso_date(value: str, label: str) -> datetime:
    if not isinstance(value, str) or not value:
        raise ValueError(f"{label} must be a non-empty ISO-8601 string")
    try:
        # Accept both `Z` and explicit offsets. `fromisoformat` in 3.11+
        # handles `Z`; we also strip trailing `Z` as a belt-and-braces step
        # for older parser paths.
        normalized = value.replace("Z", "+00:00") if value.endswith("Z") else value
        return datetime.fromisoformat(normalized)
    except ValueError as exc:
        raise ValueError(f"{label}={value!r} is not a valid ISO-8601 datetime") from exc


def _validate_window(from_date: str, to_date: str) -> tuple[str, str]:
    start = _validate_iso_date(from_date, "from_date")
    end = _validate_iso_date(to_date, "to_date")
    if start > end:
        raise ValueError(
            f"from_date ({from_date}) must not be after to_date ({to_date})",
        )
    delta_days = (end - start).total_seconds() / 86400.0
    if delta_days > _MAX_WINDOW_DAYS:
        raise ValueError(
            f"window {delta_days:.1f} days exceeds max of {_MAX_WINDOW_DAYS} days",
        )
    return from_date, to_date


# --------------------------------------------------------------------------- #
# Table resolver                                                              #
# --------------------------------------------------------------------------- #

# Environment-variable names set by the Phase 7 agent task definition.
_ENV_PATIENTS_TABLE = "ASP_PATIENTS_TABLE"
_ENV_SYMPTOMS_TABLE = "ASP_SYMPTOM_ENTRIES_TABLE"
_ENV_ACT_TABLE = "ASP_ACT_SCORES_TABLE"
_ENV_ENV_TABLE = "ASP_ENVIRONMENTAL_READINGS_TABLE"
_ENV_REGION_LINKS_TABLE = "ASP_PATIENT_REGION_TABLE"


def _resource() -> Any:
    """Return a boto3 DynamoDB resource. Separated so tests can patch."""
    return boto3.resource("dynamodb")


@lru_cache(maxsize=8)
def _table(env_var: str) -> Table:
    """Resolve a Table handle from an env-var name and cache it.

    Cached with `lru_cache` so the resource/table handshake happens once
    per process. The cache is keyed on the env-var name, not on the
    resolved value — that way a test setting `os.environ` before first
    call works as expected.
    """
    name = os.environ.get(env_var)
    if not name:
        raise RuntimeError(
            f"environment variable {env_var!r} is required but unset; "
            "refusing to silently read from the wrong table",
        )
    return cast(Table, _resource().Table(name))


def _reset_table_cache() -> None:
    """Test-only helper — clear the `_table` LRU cache between cases."""
    _table.cache_clear()


# --------------------------------------------------------------------------- #
# Tier-1 retrieval                                                            #
# --------------------------------------------------------------------------- #


@tool
def get_patient(patient_id: str) -> dict:
    """Return a single patient row keyed by patient_id (format P-NNNN).

    Fields: patient_id, age, sex, enrolled_at, act_instrument.

    Raises ValueError if patient_id is malformed or the row does not exist.
    """
    pid = _validate_patient_id(patient_id)
    resp = _table(_ENV_PATIENTS_TABLE).get_item(Key={"patient_id": pid})
    item = resp.get("Item")
    if item is None:
        raise ValueError(f"patient not found: {pid}")
    return _decode(item)


@tool
def list_patients(filters: dict | None = None) -> list[dict]:
    """List patients matching the given filters.

    Supported filter keys (all optional):
        age_min, age_max         -> int, inclusive bounds on `age`
        sex                      -> "M" | "F"
        act_instrument           -> "ACT" | "cACT"
        region_id                -> "R1".."R5"; triggers a PatientRegion
                                    lookup and a BatchGetItem into Patients.

    Performance note: this uses `Scan` with `FilterExpression` and a hard
    `Limit=500`. The demo has 200 patients; 500 gives headroom and guards
    against a runaway cost on a customer's retargeted dataset. For real
    production workloads with >1k patients, add a GSI keyed on the filter
    attribute (e.g. an `by_region` GSI) and swap to Query.
    """
    filters = dict(filters or {})
    age_min = filters.get("age_min")
    age_max = filters.get("age_max")
    sex = filters.get("sex")
    instrument = filters.get("act_instrument")
    region_id = filters.get("region_id")

    if region_id is not None:
        # Region filter: query PatientRegion first, batch-get the Patients,
        # then apply remaining filters in memory. Avoids a full-table Scan.
        rid = _validate_region_id(region_id)
        pr_resp = _table(_ENV_REGION_LINKS_TABLE).scan(
            FilterExpression=Attr("region_id").eq(rid),
            Limit=_SCAN_HARD_LIMIT,
        )
        patient_ids = [
            str(it["patient_id"]) for it in pr_resp.get("Items", []) if "patient_id" in it
        ]
        if not patient_ids:
            return []
        rows = _batch_get_patients(patient_ids)
        return [r for r in rows if _matches_in_memory(r, age_min, age_max, sex, instrument)]

    # General path — Scan the Patients table with a FilterExpression.
    filter_expr = _patients_filter_expr(age_min, age_max, sex, instrument)
    scan_kwargs: dict[str, Any] = {"Limit": _SCAN_HARD_LIMIT}
    if filter_expr is not None:
        scan_kwargs["FilterExpression"] = filter_expr
    resp = _table(_ENV_PATIENTS_TABLE).scan(**scan_kwargs)
    return [_decode(it) for it in resp.get("Items", [])]


@tool
def get_symptom_entries(patient_id: str, from_date: str, to_date: str) -> list[dict]:
    """Return symptom diary entries for a patient in [from_date, to_date].

    Dates are ISO-8601 UTC. Window must be <= 365 days. Ordered ascending
    by recorded_at.
    """
    pid = _validate_patient_id(patient_id)
    fd, td = _validate_window(from_date, to_date)
    resp = _table(_ENV_SYMPTOMS_TABLE).query(
        KeyConditionExpression=Key("patient_id").eq(pid) & Key("recorded_at").between(fd, td),
        Limit=_QUERY_HARD_LIMIT,
    )
    return [_decode(it) for it in resp.get("Items", [])]


@tool
def get_act_scores(patient_id: str, from_date: str, to_date: str) -> list[dict]:
    """Return ACT/cACT scores for a patient in [from_date, to_date].

    Dates are ISO-8601 UTC. Window must be <= 365 days. Ordered ascending
    by computed_at.
    """
    pid = _validate_patient_id(patient_id)
    fd, td = _validate_window(from_date, to_date)
    resp = _table(_ENV_ACT_TABLE).query(
        KeyConditionExpression=Key("patient_id").eq(pid) & Key("computed_at").between(fd, td),
        Limit=_QUERY_HARD_LIMIT,
    )
    return [_decode(it) for it in resp.get("Items", [])]


@tool
def get_environmental(region_id: str, from_date: str, to_date: str) -> list[dict]:
    """Return environmental readings (AQI, pollen, humidity, temp) for
    region_id in [from_date, to_date]. Hourly resolution.

    Limit 8760 (one year hourly).
    """
    rid = _validate_region_id(region_id)
    fd, td = _validate_window(from_date, to_date)
    resp = _table(_ENV_ENV_TABLE).query(
        KeyConditionExpression=Key("region_id").eq(rid) & Key("recorded_at").between(fd, td),
        Limit=_ENV_QUERY_LIMIT,
    )
    return [_decode(it) for it in resp.get("Items", [])]


@tool
def get_cohort(age_range: tuple[int, int], instrument: str) -> list[dict]:
    """Return the patient rows for the cohort defined by age_range and
    instrument ("ACT" or "cACT").

    Uses Scan with FilterExpression on age + act_instrument; hard Limit=500.
    """
    if not isinstance(age_range, (tuple, list)) or len(age_range) != 2:
        raise ValueError(
            "age_range must be a 2-tuple or 2-list of ints (low, high)",
        )
    low, high = age_range
    if not isinstance(low, int) or not isinstance(high, int) or low > high or low < 0:
        raise ValueError(f"age_range {age_range!r} invalid; expected 0 <= low <= high")
    if instrument not in ("ACT", "cACT"):
        raise ValueError(
            f"instrument {instrument!r} must be 'ACT' or 'cACT'",
        )
    filter_expr = Attr("age").between(low, high) & Attr("act_instrument").eq(instrument)
    resp = _table(_ENV_PATIENTS_TABLE).scan(
        FilterExpression=filter_expr,
        Limit=_SCAN_HARD_LIMIT,
    )
    return [_decode(it) for it in resp.get("Items", [])]


# --------------------------------------------------------------------------- #
# Tier-1 internal helpers                                                     #
# --------------------------------------------------------------------------- #


def _patients_filter_expr(
    age_min: Any,
    age_max: Any,
    sex: Any,
    instrument: Any,
) -> Any:
    expr: Any = None
    if age_min is not None:
        if not isinstance(age_min, int):
            raise ValueError(f"age_min must be int, got {type(age_min).__name__}")
        expr = _and(expr, Attr("age").gte(age_min))
    if age_max is not None:
        if not isinstance(age_max, int):
            raise ValueError(f"age_max must be int, got {type(age_max).__name__}")
        expr = _and(expr, Attr("age").lte(age_max))
    if sex is not None:
        if sex not in ("M", "F"):
            raise ValueError(f"sex must be 'M' or 'F', got {sex!r}")
        expr = _and(expr, Attr("sex").eq(sex))
    if instrument is not None:
        if instrument not in ("ACT", "cACT"):
            raise ValueError(
                f"act_instrument must be 'ACT' or 'cACT', got {instrument!r}",
            )
        expr = _and(expr, Attr("act_instrument").eq(instrument))
    return expr


def _and(a: Any, b: Any) -> Any:
    return b if a is None else a & b


def _matches_in_memory(
    row: dict,
    age_min: Any,
    age_max: Any,
    sex: Any,
    instrument: Any,
) -> bool:
    if age_min is not None and row.get("age", -1) < age_min:
        return False
    if age_max is not None and row.get("age", 10**9) > age_max:
        return False
    if sex is not None and row.get("sex") != sex:
        return False
    return not (instrument is not None and row.get("act_instrument") != instrument)


def _batch_get_patients(patient_ids: list[str]) -> list[dict]:
    """BatchGet up to 100 patients at a time (DDB limit).

    Chunks larger than 100 are split; the demo has 200 patients max so at
    most one chunk boundary is crossed in practice. We do not retry on
    UnprocessedKeys here — this is a read path, and a test flaky enough
    to UP-throttle on moto is a separate concern. For real production,
    wrap in a retry loop.
    """
    results: list[dict] = []
    table_name = os.environ[_ENV_PATIENTS_TABLE]
    resource = _resource()
    for chunk_start in range(0, len(patient_ids), 100):
        chunk = patient_ids[chunk_start : chunk_start + 100]
        resp = resource.batch_get_item(
            RequestItems={
                table_name: {
                    "Keys": [{"patient_id": pid} for pid in chunk],
                },
            },
        )
        for it in resp.get("Responses", {}).get(table_name, []):
            results.append(_decode(it))
    return results


def _decode(item: dict) -> dict:
    """Convert DynamoDB's Decimal numerics to plain int / float so the LLM
    sees ordinary JSON types and Strands' tool-call serializer doesn't
    choke on `Decimal`.
    """
    out: dict[str, Any] = {}
    for k, v in dict(item).items():
        out[k] = _decode_value(v)
    return out


def _decode_value(v: Any) -> Any:
    if isinstance(v, Decimal):
        # Integer if it has no fractional part — keeps age/day_index tidy.
        if v == v.to_integral_value():
            return int(v)
        return float(v)
    if isinstance(v, dict):
        return {k: _decode_value(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_decode_value(x) for x in v]
    return v


# --------------------------------------------------------------------------- #
# Tier-2 analytics — thin proxies into app.analytics                          #
# --------------------------------------------------------------------------- #


@tool
def compute_trend(
    series: list[tuple[str, float]],
    method: str = "linear_regression",
) -> dict:
    """Fit a trend to a time-indexed (iso_datetime, value) series.

    method ∈ {"linear_regression", "mann_kendall"}. Returns slope / intercept
    / r² / p-value for linear_regression; tau / p-value for mann_kendall.
    """
    return asdict(_compute_trend(series, method=method))  # type: ignore[arg-type]


@tool
def compute_summary_stats(series: list[float]) -> dict:
    """Return mean / median / stdev / min / max / n over a non-empty finite series."""
    return asdict(_compute_summary_stats(series))


@tool
def compare_windows(
    series_a: list[float],
    series_b: list[float],
    test: str = "welch_t",
) -> dict:
    """Welch's t-test between two windows. Reports t-statistic, p-value, and
    Cohen's d.
    """
    return asdict(_compare_windows(series_a, series_b, test=test))  # type: ignore[arg-type]


@tool
def correlate(
    series_a: list[float],
    series_b: list[float],
    method: str = "pearson",
) -> dict:
    """Correlate two same-length series. method ∈ {"pearson", "spearman"}."""
    return asdict(_correlate(series_a, series_b, method=method))  # type: ignore[arg-type]


@tool
def detect_outliers(series: list[float], method: str = "iqr") -> dict:
    """Return outlier indices + values using IQR (1.5×) or z-score (|z|>3).

    method ∈ {"iqr", "zscore"}.
    """
    return asdict(_detect_outliers(series, method=method))  # type: ignore[arg-type]


@tool
def cohort_percentiles(
    series: list[float],
    percentiles: list[int] | None = None,
) -> dict:
    """Return percentile values for the given list (default [25, 50, 75, 90])."""
    pcts = percentiles if percentiles is not None else [25, 50, 75, 90]
    return asdict(_cohort_percentiles(series, percentiles=pcts))
