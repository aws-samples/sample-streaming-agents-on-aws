"""Deterministic healthcare demo seeder.

Populates the DynamoDB tables provisioned by `infra/lib/data-stack.ts` with:

    - 200 patients (~60% ACT (age >= 12), ~40% cACT (age 4..11))
    - ~18,000 symptom entries (200 patients x 90 days)
    - ~10,800 environmental readings (5 regions x 90 days x 24 hours)
    - 5 regions, 200 patient -> region links
    - Signal injection:
        * ~15% of patients (30) on a "declining" trajectory
        * ~10% (20) show strong pollen correlation
        * one cluster of 5 patients with rescue-inhaler overuse

Design refs: §7.4, §8.3, §9.3, §10.8 (determinism), §10.9 (ACT bounds).
Requirements: R7.1–R7.6, R9.2 (determinism property).

Determinism contract
--------------------

Every row's content is a pure function of (a) the caller-supplied `seed` and
(b) the row's ordinal position in the generation sequence. The sequence is
fixed by this module:

    1. patients (P-0001 .. P-0200)            -> Patients
    2. patient-region links (in patient order) -> PatientRegion
    3. environmental readings (R1..R5, then day 0..89, then hour 0..23)
                                               -> EnvironmentalReadings
    4. per-patient symptom entries + ACT scores, day 0..89
                                               -> SymptomEntries, ActScores

Re-running `seed_demo_data(seed=42)` twice produces byte-identical table
contents (asserted by `backend/tests/property/test_seed_determinism.py`).

No Strands / FastAPI dependencies — this module runs from the `backend/.venv`
but uses only numpy + boto3 + stdlib so it can be packaged as a Lambda
asset without dragging the agent service into the seeder image.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
import time
from collections.abc import Iterable, Mapping
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any, cast

import boto3
import numpy as np

# Allow both `python -m seed_ddb` and `python scripts/seed_ddb.py` to import
# sibling `act_scoring` regardless of whether the caller has added `scripts/`
# to PYTHONPATH (CDK custom-resource Lambda packages `scripts/` directly and
# calls the handler).
_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

from act_scoring import classify, score_act, score_cact  # noqa: E402

log = logging.getLogger("asp.seeder")

# --------------------------------------------------------------------------- #
# Contract constants — volume targets from Design §8.3 / R7.1                #
# --------------------------------------------------------------------------- #

N_PATIENTS = 200
N_DAYS = 90
N_REGIONS = 5
N_HOURS_PER_DAY = 24

N_UNCONTROLLED_COHORT = 30  # ~15% declining trajectory
N_POLLEN_SENSITIVE = 20  # ~10% pollen-correlated
N_RESCUE_OVERUSE_CLUSTER = 5

REGION_IDS: tuple[str, ...] = tuple(f"R{i}" for i in range(1, N_REGIONS + 1))

# DynamoDB BatchWriteItem limit.
_BATCH_SIZE = 25
_BATCH_RETRY_CAP = 10
_BATCH_BASE_BACKOFF_S = 0.1

# Environment-variable names used by the Lambda + CLI.
ENV_PATIENTS_TABLE = "ASP_PATIENTS_TABLE"
ENV_SYMPTOMS_TABLE = "ASP_SYMPTOM_ENTRIES_TABLE"
ENV_ACT_TABLE = "ASP_ACT_SCORES_TABLE"
ENV_ENV_TABLE = "ASP_ENVIRONMENTAL_READINGS_TABLE"
ENV_REGION_LINKS_TABLE = "ASP_PATIENT_REGION_TABLE"


# --------------------------------------------------------------------------- #
# Summary type                                                                #
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class SeedSummary:
    """Row counts returned from `seed_demo_data` and surfaced as a CFN
    custom-resource output so the stack outputs include the seeded volumes.
    """

    patients: int
    symptom_entries: int
    env_rows: int
    act_scores: int
    regions: int
    patient_region_links: int
    seed: int

    def as_dict(self) -> dict[str, int]:
        return asdict(self)


# --------------------------------------------------------------------------- #
# Time anchor                                                                 #
# --------------------------------------------------------------------------- #

# The "end of window" anchor. We derive the seed from this anchor so repeat
# runs at wall-clock time T and T+1d still produce identical data (R7.2).
# Using a fixed anchor inside the module (not `datetime.now()`) keeps seeds
# content-stable across CI reruns.
_WINDOW_END = datetime(2024, 12, 31, 0, 0, 0, tzinfo=UTC)


def _day_iso(day_index: int) -> str:
    """ISO-8601 UTC with millisecond precision for the midnight of a day.

    `day_index = 0` is the oldest day in the 90-day window;
    `day_index = N_DAYS - 1` is the most recent.
    """
    d = _WINDOW_END - timedelta(days=(N_DAYS - 1 - day_index))
    return d.strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _day_hour_iso(day_index: int, hour: int) -> str:
    d = _WINDOW_END - timedelta(days=(N_DAYS - 1 - day_index))
    d = d.replace(hour=hour)
    return d.strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _daily_bucket(day_index: int) -> str:
    """`recorded_at_bucket` for the EnvironmentalReadings.by_date GSI — we
    bucket by day so the secondary index key has low cardinality (one row per
    day per region) and `Query` calls are cheap.
    """
    d = _WINDOW_END - timedelta(days=(N_DAYS - 1 - day_index))
    return d.strftime("%Y-%m-%d")


# --------------------------------------------------------------------------- #
# Random generator helpers                                                    #
# --------------------------------------------------------------------------- #


def _rng(seed: int, salt: str) -> np.random.Generator:
    """Derive a sub-stream per phase so a change to one phase's generation
    doesn't cascade into the others.

    `numpy.random.SeedSequence` hashes `(seed, salt)` and spawns an
    independent bit generator. Streams are jump-ahead-safe: same seed + same
    salt → same sequence, byte-identical.
    """
    ss = np.random.SeedSequence([seed, sum(ord(c) for c in salt)])
    return np.random.default_rng(ss)


def _float(rng: np.random.Generator, lo: float, hi: float) -> float:
    return float(rng.uniform(lo, hi))


def _int(rng: np.random.Generator, lo: int, hi_inclusive: int) -> int:
    return int(rng.integers(lo, hi_inclusive + 1))


# --------------------------------------------------------------------------- #
# DDB helpers                                                                 #
# --------------------------------------------------------------------------- #


def _require_env(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise RuntimeError(
            f"environment variable {name!r} is required but unset; "
            "the seeder refuses to guess table names.",
        )
    return value


def _to_ddb(value: object) -> object:  # noqa: PLR0911 — simple dispatch; each branch is one-liner
    """Convert Python numerics to Decimal so boto3's DynamoDB resource
    accepts them. Floats are not natively supported by DynamoDB — boto3
    would raise `TypeError` if we hand it a raw float.

    Strings / ints / bools / None / nested dicts / lists are passed through.
    """
    if isinstance(value, bool):
        return value
    if isinstance(value, float):
        # Round to 4 decimals; DynamoDB rejects non-finite and there's no
        # signal value in more precision for our domain.
        return Decimal(f"{value:.4f}")
    if isinstance(value, int):
        return value
    if isinstance(value, dict):
        return {k: _to_ddb(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_to_ddb(v) for v in value]
    if isinstance(value, tuple):
        return [_to_ddb(v) for v in value]
    return value


def _batch_write(
    ddb: Any,
    table_name: str,
    items: Iterable[Mapping[str, object]],
) -> int:
    """Batch-write with retry-on-UnprocessedItems. Returns count of rows written.

    Design §8.3 loop invariant: UnprocessedItems are retried until empty or
    the retry cap (10) is reached; otherwise raises.
    """
    buffer: list[dict[str, object]] = []
    written = 0
    batch_n = 0

    def flush() -> None:
        nonlocal written, batch_n
        if not buffer:
            return
        batch_n += 1
        put_requests = [
            {"PutRequest": {"Item": {k: _to_ddb(v) for k, v in it.items()}}} for it in buffer
        ]
        request_items = {table_name: put_requests}
        retries = 0
        while True:
            resp = ddb.batch_write_item(RequestItems=request_items)
            unprocessed = resp.get("UnprocessedItems", {}) or {}
            if not unprocessed:
                written += len(buffer)
                buffer.clear()
                return
            retries += 1
            if retries > _BATCH_RETRY_CAP:
                raise RuntimeError(
                    f"batch_write_item for {table_name} still has unprocessed items "
                    f"after {_BATCH_RETRY_CAP} retries; aborting",
                )
            # Exponential backoff with a deterministic (no jitter) schedule so
            # determinism testing remains stable. Real-world UnprocessedItems
            # under moto is always 0; the retry path is tested indirectly.
            time.sleep(_BATCH_BASE_BACKOFF_S * (2 ** (retries - 1)))
            request_items = unprocessed

    for item in items:
        buffer.append(dict(item))
        if len(buffer) >= _BATCH_SIZE:
            flush()
    flush()
    log.info("wrote %d rows across %d batches to %s", written, batch_n, table_name)
    return written


# --------------------------------------------------------------------------- #
# Phase 1 — patients                                                          #
# --------------------------------------------------------------------------- #


def _generate_patients(seed: int) -> list[dict[str, object]]:
    """Generate the 200 patient rows.

    Age distribution: blend pediatric (4..11, cACT) and adolescent/adult
    (12..17 mostly, a few 18+, all ACT). Target mix is ~40% cACT / ~60% ACT.
    """
    rng = _rng(seed, "patients")
    patients: list[dict[str, object]] = []

    # Deterministic sex split ~ 50/50.
    sex_choices = rng.choice(["M", "F"], size=N_PATIENTS, p=[0.5, 0.5])
    # Age: 40% in [4, 11] (cACT), 60% in [12, 17] (ACT). A few adults (18-21)
    # could be modelled but the pediatric focus is explicit in the proposal.
    cact_count = int(round(N_PATIENTS * 0.4))
    # Ages in stable sorted order by index so a seed change only reshuffles
    # within age buckets, not across them.
    cact_ages = rng.integers(4, 12, size=cact_count).tolist()  # [4, 11]
    act_ages = rng.integers(12, 18, size=N_PATIENTS - cact_count).tolist()  # [12, 17]
    ages = cact_ages + act_ages
    # Shuffle so patient_id order doesn't leak the instrument bucket.
    ages_arr = np.array(ages, dtype=np.int64)
    perm = rng.permutation(len(ages_arr))
    ages_arr = ages_arr[perm]

    for i in range(N_PATIENTS):
        age = int(ages_arr[i])
        instrument = "cACT" if age < 12 else "ACT"
        enrolled_days_ago = _int(rng, 90, 365)
        enrolled_at = (_WINDOW_END - timedelta(days=enrolled_days_ago)).strftime(
            "%Y-%m-%dT%H:%M:%S.000Z",
        )
        patients.append(
            {
                "patient_id": f"P-{i + 1:04d}",
                "age": age,
                "sex": str(sex_choices[i]),
                "enrolled_at": enrolled_at,
                "act_instrument": instrument,
            },
        )
    return patients


# --------------------------------------------------------------------------- #
# Phase 2 — region assignments                                                #
# --------------------------------------------------------------------------- #


def _generate_region_links(
    seed: int,
    patients: list[dict[str, object]],
) -> list[dict[str, object]]:
    rng = _rng(seed, "region_links")
    region_idx = rng.integers(0, N_REGIONS, size=len(patients))
    return [
        {
            "patient_id": str(p["patient_id"]),
            "region_id": REGION_IDS[int(region_idx[i])],
        }
        for i, p in enumerate(patients)
    ]


# --------------------------------------------------------------------------- #
# Phase 3 — environmental readings                                            #
# --------------------------------------------------------------------------- #


def _generate_env_rows(seed: int) -> list[dict[str, object]]:
    """Hourly env readings per region for the 90-day window.

    Signals layered on top of regional baselines:
      * a diurnal AQI curve (worst mid-afternoon) so the agent can plausibly
        correlate with daytime symptom severity;
      * a pollen seasonality bump (late-window spike mirroring spring-like
        peaks);
      * small gaussian noise so analytics tools actually have to work.
    """
    rng = _rng(seed, "env")
    rows: list[dict[str, object]] = []

    # Regional baselines — different regions have different air-quality
    # profiles so the cohort signals are cleanly distinguishable.
    region_aqi_base = np.array([40, 55, 70, 80, 100], dtype=np.float64)
    region_pollen_base = np.array([3.0, 4.5, 5.5, 6.0, 7.0], dtype=np.float64)
    region_humidity_base = np.array([55, 60, 65, 70, 75], dtype=np.float64)
    region_temp_base = np.array([22, 24, 26, 28, 30], dtype=np.float64)

    # Day-of-window pollen bump: a broad peak over days 60..85.
    pollen_bump = np.clip(
        np.exp(-(((np.arange(N_DAYS) - 75) / 10) ** 2)),
        0.0,
        1.0,
    )

    for ri, region_id in enumerate(REGION_IDS):
        for day_index in range(N_DAYS):
            bucket = _daily_bucket(day_index)
            for hour in range(N_HOURS_PER_DAY):
                # Diurnal AQI: worst ~14:00, best ~04:00.
                hour_factor = 1.0 + 0.35 * np.sin((hour - 4) / 24 * 2 * np.pi)
                aqi_noise = float(rng.normal(0, 5))
                aqi = float(
                    np.clip(region_aqi_base[ri] * hour_factor + aqi_noise, 0, 500),
                )

                pollen_noise = float(rng.normal(0, 0.4))
                pollen = float(
                    np.clip(
                        region_pollen_base[ri] + 4.0 * pollen_bump[day_index] + pollen_noise,
                        0.0,
                        12.0,
                    ),
                )

                humidity = float(
                    np.clip(region_humidity_base[ri] + float(rng.normal(0, 5)), 0, 100),
                )
                temp = float(region_temp_base[ri] + float(rng.normal(0, 2)))

                rows.append(
                    {
                        "region_id": region_id,
                        "recorded_at": _day_hour_iso(day_index, hour),
                        "recorded_at_bucket": bucket,
                        "aqi": aqi,
                        "pollen_index": pollen,
                        "humidity": humidity,
                        "temperature_c": temp,
                    },
                )

    return rows


# --------------------------------------------------------------------------- #
# Phase 4 — symptom entries + ACT scores (signal-injected)                    #
# --------------------------------------------------------------------------- #


def _env_day_summary(env_rows: list[dict[str, object]]) -> dict[tuple[str, str], dict[str, float]]:
    """Pre-aggregate env data by (region_id, date_bucket) for fast lookup
    during per-patient symptom generation.

    Returns mean aqi + mean pollen + mean humidity per region+day. Pre-aggregating
    keeps the O(N_patients * N_days) symptom loop from O-N-log-N on env lookups.
    """
    buckets: dict[tuple[str, str], list[tuple[float, float, float]]] = {}
    for row in env_rows:
        key = (str(row["region_id"]), str(row["recorded_at_bucket"]))
        buckets.setdefault(key, []).append(
            (
                float(cast(Any, row["aqi"])),
                float(cast(Any, row["pollen_index"])),
                float(cast(Any, row["humidity"])),
            ),
        )
    summary: dict[tuple[str, str], dict[str, float]] = {}
    for key, triples in buckets.items():
        n = len(triples)
        summary[key] = {
            "aqi": sum(t[0] for t in triples) / n,
            "pollen_index": sum(t[1] for t in triples) / n,
            "humidity": sum(t[2] for t in triples) / n,
        }
    return summary


def _symptom_base(
    day_index: int,
    is_uncontrolled: bool,
    is_pollen_sensitive: bool,
    pollen_today: float,
) -> float:
    """Per-day "symptom severity" latent in [0, 1].

    Higher = more symptoms. The latent score drives each per-question score
    in a stable way (see `_responses_from_base`). Keeping this as one latent
    makes signal-injection deterministic and auditable:

      * uncontrolled cohort: base drifts linearly from ~0.2 (day 0) to ~0.7
        (day 89) — a 90-day decline.
      * pollen-sensitive: base adds a term proportional to today's pollen
        minus the cohort median (~5) so high-pollen days spike severity.
      * everyone: a small fixed noise term is added in the caller so the
        shape is legible to the analytics tools but not deterministic-equal
        per-patient.
    """
    trend = (
        0.2 + (day_index / (N_DAYS - 1)) * 0.5
        if is_uncontrolled
        else 0.25  # stable, well-controlled patients
    )

    if is_pollen_sensitive:
        # Pollen index 0..12; subtract a ~median baseline and scale.
        pollen_contribution = max(0.0, (pollen_today - 5.0) / 7.0) * 0.35
    else:
        pollen_contribution = 0.0

    return min(1.0, trend + pollen_contribution)


def _responses_from_base(
    rng: np.random.Generator,
    base: float,
    instrument: str,
) -> list[int]:
    """Convert a latent severity in [0, 1] to a set of per-question scores
    that respect the instrument's bounds.

    ACT: each question 1..5, with 1 = most symptomatic and 5 = least.
    cACT: child questions 0..3 (0 = most symptomatic, 3 = least);
          caregiver questions 0..5 (0 = most symptomatic, 5 = least).

    Mapping: the higher `base` is (more symptoms), the closer scores trend
    toward the "most symptomatic" end of each scale, with per-question noise
    so tools like `correlate` have real variance to find.
    """
    if instrument == "ACT":
        # Map base -> target mean score on [1, 5]: base 0 -> 5, base 1 -> 1.
        target = 5 - base * 4
        responses: list[int] = []
        for _ in range(5):
            noisy = target + float(rng.normal(0, 0.7))
            responses.append(int(np.clip(round(noisy), 1, 5)))
        return responses

    # cACT: 4 child questions 0..3, 3 caregiver 0..5.
    responses = []
    for _ in range(4):
        target_child = 3 - base * 3
        noisy = target_child + float(rng.normal(0, 0.6))
        responses.append(int(np.clip(round(noisy), 0, 3)))
    for _ in range(3):
        target_care = 5 - base * 5
        noisy = target_care + float(rng.normal(0, 0.8))
        responses.append(int(np.clip(round(noisy), 0, 5)))
    return responses


def _generate_symptom_and_act(
    seed: int,
    patients: list[dict[str, object]],
    region_links: list[dict[str, object]],
    env_summary: dict[tuple[str, str], dict[str, float]],
) -> tuple[list[dict[str, object]], list[dict[str, object]]]:
    """Per patient, per day: one SymptomEntry + one ACT/cACT score row."""
    rng = _rng(seed, "symptoms")

    # Cohort assignment — deterministic choice of 30 uncontrolled patients,
    # 20 pollen-sensitive, 5 rescue-inhaler overuse. We permute patient
    # indices once so the same seed always produces the same cohorts.
    perm = rng.permutation(N_PATIENTS)
    uncontrolled_cohort = set(perm[:N_UNCONTROLLED_COHORT].tolist())
    # Pollen cohort drawn from the remaining to avoid cohort overlap
    # confounding signal analysis.
    pollen_sensitive = set(
        perm[N_UNCONTROLLED_COHORT : N_UNCONTROLLED_COHORT + N_POLLEN_SENSITIVE].tolist(),
    )
    # Rescue overuse is a sub-cluster of the uncontrolled cohort (realistic —
    # people with poor control lean on rescue inhalers).
    rescue_cluster = set(perm[:N_RESCUE_OVERUSE_CLUSTER].tolist())

    patient_region: dict[str, str] = {
        str(link["patient_id"]): str(link["region_id"]) for link in region_links
    }

    symptom_rows: list[dict[str, object]] = []
    act_rows: list[dict[str, object]] = []

    for idx, patient in enumerate(patients):
        patient_id = str(patient["patient_id"])
        instrument = str(patient["act_instrument"])
        region_id = patient_region[patient_id]
        is_unc = idx in uncontrolled_cohort
        is_pol = idx in pollen_sensitive
        is_overuse = idx in rescue_cluster

        for day_index in range(N_DAYS):
            bucket = _daily_bucket(day_index)
            env = env_summary.get(
                (region_id, bucket),
                {"aqi": 50.0, "pollen_index": 4.0, "humidity": 60.0},
            )
            pollen_today = float(env["pollen_index"])
            base = _symptom_base(day_index, is_unc, is_pol, pollen_today)

            responses = _responses_from_base(rng, base, instrument)
            total = score_act(responses) if instrument == "ACT" else score_cact(responses)
            control = classify(total, cast(Any, instrument))

            nighttime_waking = int(rng.binomial(1, p=min(0.9, base)))  # bool 0/1
            puffs = int(rng.integers(0, 4))
            if is_overuse and base > 0.45:
                puffs = int(rng.integers(7, 12))  # >6 per clause in the spec
            elif base > 0.5:
                puffs = int(rng.integers(2, 6))

            recorded_at = _day_iso(day_index)
            symptom_rows.append(
                {
                    "patient_id": patient_id,
                    "recorded_at": recorded_at,
                    "day_index": day_index,
                    "latent_severity": float(base),
                    "responses": responses,
                    "nighttime_waking": nighttime_waking,
                    "rescue_puffs": puffs,
                    "env_region_id": region_id,
                    "env_aqi_day_mean": float(env["aqi"]),
                    "env_pollen_day_mean": float(env["pollen_index"]),
                },
            )
            act_rows.append(
                {
                    "patient_id": patient_id,
                    "computed_at": recorded_at,
                    "instrument": instrument,
                    "total": int(total),
                    "classification": control,
                    "day_index": day_index,
                },
            )

    return symptom_rows, act_rows


# --------------------------------------------------------------------------- #
# Public entrypoint                                                           #
# --------------------------------------------------------------------------- #


def seed_demo_data(
    seed: int = 42,
    *,
    ddb_resource: Any | None = None,
) -> dict[str, int]:
    """Generate and write the full demo dataset.

    `ddb_resource` is a `boto3.resource('dynamodb')`; callers (CLI + the
    Lambda handler) can pass a pre-configured resource (e.g. pointing at
    moto) but production usage falls back to the default constructor.

    Returns a plain dict suitable as the `Data` payload of a CFN custom
    resource response.
    """
    if seed < 0:
        raise ValueError(f"seed must be non-negative, got {seed}")

    patients_table = _require_env(ENV_PATIENTS_TABLE)
    symptoms_table = _require_env(ENV_SYMPTOMS_TABLE)
    act_table = _require_env(ENV_ACT_TABLE)
    env_table = _require_env(ENV_ENV_TABLE)
    region_table = _require_env(ENV_REGION_LINKS_TABLE)

    ddb = ddb_resource if ddb_resource is not None else boto3.resource("dynamodb")
    client = ddb.meta.client  # for batch_write_item

    log.info("seed_demo_data starting (seed=%d)", seed)

    # Phase 1 — patients
    patients = _generate_patients(seed)
    assert len(patients) == N_PATIENTS  # loop postcondition (Design §8.3)
    written_patients = _batch_write(client, patients_table, patients)

    # Phase 2 — region assignments
    region_links = _generate_region_links(seed, patients)
    assert len(region_links) == N_PATIENTS
    written_region_links = _batch_write(client, region_table, region_links)

    # Phase 3 — environmental readings
    env_rows = _generate_env_rows(seed)
    assert len(env_rows) == N_REGIONS * N_DAYS * N_HOURS_PER_DAY
    written_env = _batch_write(client, env_table, env_rows)

    # Phase 4 — symptom entries + ACT scores
    env_summary = _env_day_summary(env_rows)
    symptom_rows, act_rows = _generate_symptom_and_act(
        seed,
        patients,
        region_links,
        env_summary,
    )
    assert len(symptom_rows) == N_PATIENTS * N_DAYS
    assert len(act_rows) == N_PATIENTS * N_DAYS
    written_symptoms = _batch_write(client, symptoms_table, symptom_rows)
    written_act = _batch_write(client, act_table, act_rows)

    summary = SeedSummary(
        patients=written_patients,
        symptom_entries=written_symptoms,
        env_rows=written_env,
        act_scores=written_act,
        regions=N_REGIONS,
        patient_region_links=written_region_links,
        seed=seed,
    )
    log.info("seed_demo_data complete: %s", summary.as_dict())
    return summary.as_dict()


# --------------------------------------------------------------------------- #
# CLI — `python -m seed_ddb --seed 42`                                        #
# --------------------------------------------------------------------------- #


def _parse_args(argv: list[str] | None) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="Seed the Agentic Streaming Pattern healthcare demo tables.",
    )
    p.add_argument("--seed", type=int, default=42, help="RNG seed (default: 42)")
    p.add_argument(
        "--log-level",
        default="INFO",
        choices=["DEBUG", "INFO", "WARNING", "ERROR"],
        help="Log level (default: INFO)",
    )
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    logging.basicConfig(
        level=getattr(logging, args.log_level),
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    summary = seed_demo_data(seed=args.seed)
    # Print JSON so the operator can pipe into jq if needed.
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())


__all__ = [
    "ENV_ACT_TABLE",
    "ENV_ENV_TABLE",
    "ENV_PATIENTS_TABLE",
    "ENV_REGION_LINKS_TABLE",
    "ENV_SYMPTOMS_TABLE",
    "N_DAYS",
    "N_PATIENTS",
    "N_REGIONS",
    "REGION_IDS",
    "SeedSummary",
    "main",
    "seed_demo_data",
]
