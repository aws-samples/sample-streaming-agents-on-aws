"""ACT and cACT score computation and clinical-control classification.

Pure functions — no AWS, no I/O, no numpy. The seeder and future analytics
callers both rely on these for ground-truth instrument bounds (Design §10.9).

Instrument spec (summarised from the validated GINA / ATS source materials;
see docs/references for the full citations. Numeric ranges below are the
contract; any change invalidates the seeded dataset).

**Adult/Child ACT (ages 12+)** — 5 questions, each scored 1..5, total in [5, 25].
    total >= 20       : controlled
    16 <= total <= 19 : not_well_controlled
    total <= 15       : very_poorly_controlled

**Childhood ACT (cACT, ages 4..11)** — 7 questions:
    - 4 child-reported items, each scored 0..3 (max 12)
    - 3 caregiver-reported items, each scored 0..5 (max 15)
    - total in [0, 27]
    total >= 20       : controlled
    12 <= total <= 19 : not_well_controlled
    total <= 11       : very_poorly_controlled

Both instruments raise `ValueError` on out-of-range inputs rather than
clamping silently — a seeded row with a mis-scored response is a data bug
we want to surface, not hide.
"""

from __future__ import annotations

from typing import Literal

Instrument = Literal["ACT", "cACT"]
Classification = Literal["controlled", "not_well_controlled", "very_poorly_controlled"]

# Per-question score ranges (inclusive, inclusive).
_ACT_Q_MIN, _ACT_Q_MAX = 1, 5
_CACT_CHILD_MIN, _CACT_CHILD_MAX = 0, 3
_CACT_CAREGIVER_MIN, _CACT_CAREGIVER_MAX = 0, 5

# Question counts.
_ACT_QUESTIONS = 5
_CACT_CHILD_QUESTIONS = 4
_CACT_CAREGIVER_QUESTIONS = 3
_CACT_TOTAL_QUESTIONS = _CACT_CHILD_QUESTIONS + _CACT_CAREGIVER_QUESTIONS  # 7

# Total bounds, derived and asserted in tests — hardcoded here for clarity.
ACT_TOTAL_MIN, ACT_TOTAL_MAX = 5, 25
CACT_TOTAL_MIN, CACT_TOTAL_MAX = 0, 27


def _check_int(value: object, label: str) -> int:
    if not isinstance(value, int) or isinstance(value, bool):
        raise ValueError(f"{label} must be int, got {type(value).__name__}")
    return value


def score_act(responses: list[int]) -> int:
    """Return the total ACT score for 5 responses in [1, 5].

    Raises ValueError if `len(responses) != 5` or any response is outside
    the per-question bounds.
    """
    if len(responses) != _ACT_QUESTIONS:
        raise ValueError(
            f"ACT requires {_ACT_QUESTIONS} responses, got {len(responses)}",
        )
    total = 0
    for i, raw in enumerate(responses):
        r = _check_int(raw, f"responses[{i}]")
        if not (_ACT_Q_MIN <= r <= _ACT_Q_MAX):
            raise ValueError(
                f"responses[{i}] = {r} out of range [{_ACT_Q_MIN}, {_ACT_Q_MAX}] for ACT",
            )
        total += r
    return total


def score_cact(responses: list[int]) -> int:
    """Return the total cACT score for 7 responses.

    Ordering: first 4 responses are the child-reported questions (each 0..3),
    the remaining 3 are caregiver-reported (each 0..5). Ordering is positional
    so this function does not accept kwargs — callers (seeder, tests) must
    assemble the list in the documented order.
    """
    if len(responses) != _CACT_TOTAL_QUESTIONS:
        raise ValueError(
            f"cACT requires {_CACT_TOTAL_QUESTIONS} responses "
            f"(first {_CACT_CHILD_QUESTIONS} child 0..3, then "
            f"{_CACT_CAREGIVER_QUESTIONS} caregiver 0..5), got {len(responses)}",
        )
    total = 0
    for i, raw in enumerate(responses):
        r = _check_int(raw, f"responses[{i}]")
        if i < _CACT_CHILD_QUESTIONS:
            if not (_CACT_CHILD_MIN <= r <= _CACT_CHILD_MAX):
                raise ValueError(
                    f"child responses[{i}] = {r} out of range "
                    f"[{_CACT_CHILD_MIN}, {_CACT_CHILD_MAX}]",
                )
        elif not (_CACT_CAREGIVER_MIN <= r <= _CACT_CAREGIVER_MAX):
            raise ValueError(
                f"caregiver responses[{i}] = {r} out of range "
                f"[{_CACT_CAREGIVER_MIN}, {_CACT_CAREGIVER_MAX}]",
            )
        total += r
    return total


def classify(total: int, instrument: Instrument) -> Classification:
    """Map a total score to a clinical-control label for the given instrument.

    Raises ValueError on an out-of-range total — we want a screaming failure,
    not a silent miscategorisation, if upstream produced an impossible score.
    """
    if instrument == "ACT":
        if not (ACT_TOTAL_MIN <= total <= ACT_TOTAL_MAX):
            raise ValueError(
                f"ACT total {total} out of range [{ACT_TOTAL_MIN}, {ACT_TOTAL_MAX}]",
            )
        if total >= 20:
            return "controlled"
        if total >= 16:
            return "not_well_controlled"
        return "very_poorly_controlled"

    if instrument == "cACT":
        if not (CACT_TOTAL_MIN <= total <= CACT_TOTAL_MAX):
            raise ValueError(
                f"cACT total {total} out of range [{CACT_TOTAL_MIN}, {CACT_TOTAL_MAX}]",
            )
        if total >= 20:
            return "controlled"
        if total >= 12:
            return "not_well_controlled"
        return "very_poorly_controlled"

    raise ValueError(f"unknown instrument {instrument!r}; expected 'ACT' or 'cACT'")


__all__ = [
    "ACT_TOTAL_MAX",
    "ACT_TOTAL_MIN",
    "CACT_TOTAL_MAX",
    "CACT_TOTAL_MIN",
    "Classification",
    "Instrument",
    "classify",
    "score_act",
    "score_cact",
]
