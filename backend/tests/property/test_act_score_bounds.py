"""Property: computed ACT/cACT scores stay within validated instrument bounds.

**Validates: Requirements 7.5 (Design §10.9)**

For every valid per-question input vector:
    ACT  -> 5 <= total <= 25
    cACT -> 0 <= total <= 27

And the `classify(total, instrument)` mapping respects the documented
thresholds. Out-of-range inputs raise `ValueError` — the scorer never
silently clamps.
"""

from __future__ import annotations

import pytest
from hypothesis import given
from hypothesis import strategies as st
from scripts.act_scoring import (
    ACT_TOTAL_MAX,
    ACT_TOTAL_MIN,
    CACT_TOTAL_MAX,
    CACT_TOTAL_MIN,
    classify,
    score_act,
    score_cact,
)


@given(
    responses=st.lists(
        st.integers(min_value=1, max_value=5),
        min_size=5,
        max_size=5,
    ),
)
def test_score_act_within_bounds(responses: list[int]) -> None:
    total = score_act(responses)
    assert ACT_TOTAL_MIN <= total <= ACT_TOTAL_MAX


@given(
    child=st.lists(
        st.integers(min_value=0, max_value=3),
        min_size=4,
        max_size=4,
    ),
    caregiver=st.lists(
        st.integers(min_value=0, max_value=5),
        min_size=3,
        max_size=3,
    ),
)
def test_score_cact_within_bounds(child: list[int], caregiver: list[int]) -> None:
    total = score_cact([*child, *caregiver])
    assert CACT_TOTAL_MIN <= total <= CACT_TOTAL_MAX


@given(total=st.integers(min_value=ACT_TOTAL_MIN, max_value=ACT_TOTAL_MAX))
def test_classify_act_monotone(total: int) -> None:
    label = classify(total, "ACT")
    if total >= 20:
        assert label == "controlled"
    elif total >= 16:
        assert label == "not_well_controlled"
    else:
        assert label == "very_poorly_controlled"


@given(total=st.integers(min_value=CACT_TOTAL_MIN, max_value=CACT_TOTAL_MAX))
def test_classify_cact_monotone(total: int) -> None:
    label = classify(total, "cACT")
    if total >= 20:
        assert label == "controlled"
    elif total >= 12:
        assert label == "not_well_controlled"
    else:
        assert label == "very_poorly_controlled"


def test_score_act_rejects_out_of_range() -> None:
    with pytest.raises(ValueError, match="out of range"):
        score_act([1, 2, 3, 4, 6])  # 6 is above max
    with pytest.raises(ValueError, match="out of range"):
        score_act([0, 2, 3, 4, 5])  # 0 is below min


def test_score_act_rejects_wrong_length() -> None:
    with pytest.raises(ValueError, match="requires 5 responses"):
        score_act([1, 2, 3, 4])
    with pytest.raises(ValueError, match="requires 5 responses"):
        score_act([1, 2, 3, 4, 5, 5])


def test_score_cact_rejects_out_of_range() -> None:
    # child response > 3
    with pytest.raises(ValueError, match="child responses"):
        score_cact([0, 0, 0, 4, 0, 0, 0])
    # caregiver response > 5
    with pytest.raises(ValueError, match="caregiver responses"):
        score_cact([0, 0, 0, 0, 0, 0, 6])


def test_classify_rejects_out_of_range() -> None:
    with pytest.raises(ValueError, match="ACT total"):
        classify(ACT_TOTAL_MAX + 1, "ACT")
    with pytest.raises(ValueError, match="ACT total"):
        classify(ACT_TOTAL_MIN - 1, "ACT")
    with pytest.raises(ValueError, match="cACT total"):
        classify(CACT_TOTAL_MAX + 1, "cACT")


def test_classify_unknown_instrument() -> None:
    with pytest.raises(ValueError, match="unknown instrument"):
        classify(20, "FEV1")  # type: ignore[arg-type]
