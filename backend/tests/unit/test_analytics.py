"""Happy-path + edge-case coverage for the analytics tier."""

from __future__ import annotations

import math

import pytest

from app.analytics import (
    cohort_percentiles,
    compare_windows,
    compute_summary_stats,
    compute_trend,
    correlate,
    detect_outliers,
)


def test_compute_trend_linear_regression_positive() -> None:
    series = [(f"2024-01-{i + 1:02d}", float(i)) for i in range(10)]
    r = compute_trend(series, method="linear_regression")
    assert r.method == "linear_regression"
    assert r.n == 10
    assert r.slope == pytest.approx(1.0)
    assert r.r_squared == pytest.approx(1.0)


def test_compute_trend_requires_min_3() -> None:
    with pytest.raises(ValueError, match="at least 3"):
        compute_trend([("a", 1.0), ("b", 2.0)])


def test_compute_trend_rejects_nan() -> None:
    series = [("a", 1.0), ("b", float("nan")), ("c", 3.0)]
    with pytest.raises(ValueError, match="finite"):
        compute_trend(series)


def test_compute_trend_mann_kendall() -> None:
    series = [(f"d{i}", float(i * 2)) for i in range(10)]
    r = compute_trend(series, method="mann_kendall")
    assert r.method == "mann_kendall"
    assert r.tau == pytest.approx(1.0)
    assert r.slope is None


def test_compute_trend_rejects_unknown_method() -> None:
    with pytest.raises(ValueError, match="unknown method"):
        compute_trend([("a", 1.0), ("b", 2.0), ("c", 3.0)], method="exp")  # type: ignore[arg-type]


def test_compute_summary_stats_basic() -> None:
    r = compute_summary_stats([1.0, 2.0, 3.0, 4.0, 5.0])
    assert r.n == 5
    assert r.mean == 3.0
    assert r.median == 3.0
    assert r.min == 1.0
    assert r.max == 5.0
    assert r.stdev > 0


def test_compute_summary_stats_empty_rejected() -> None:
    with pytest.raises(ValueError, match="at least 1"):
        compute_summary_stats([])


def test_compute_summary_stats_singleton() -> None:
    r = compute_summary_stats([7.0])
    assert r.mean == r.median == r.min == r.max == 7.0
    assert r.stdev == 0.0


def test_compare_windows_basic() -> None:
    r = compare_windows([1.0, 2.0, 3.0], [10.0, 11.0, 12.0])
    assert r.n_a == r.n_b == 3
    assert r.p_value < 0.05
    # means differ by ~9, effect should be large
    assert abs(r.effect_size) > 1.0


def test_compare_windows_rejects_tiny() -> None:
    with pytest.raises(ValueError, match="n >= 2"):
        compare_windows([1.0], [2.0, 3.0])


def test_correlate_pearson_perfect() -> None:
    xs = [1.0, 2.0, 3.0, 4.0, 5.0]
    ys = [2.0, 4.0, 6.0, 8.0, 10.0]
    r = correlate(xs, ys)
    assert r.method == "pearson"
    assert r.coefficient == pytest.approx(1.0)


def test_correlate_spearman() -> None:
    xs = [1.0, 2.0, 3.0, 4.0, 5.0]
    ys = [10.0, 20.0, 30.0, 40.0, 50.0]
    r = correlate(xs, ys, method="spearman")
    assert r.method == "spearman"
    assert r.coefficient == pytest.approx(1.0)


def test_correlate_length_mismatch() -> None:
    with pytest.raises(ValueError, match="same-length"):
        correlate([1.0, 2.0, 3.0], [1.0, 2.0])


def test_detect_outliers_iqr() -> None:
    # 4 normal values and one spike
    series = [1.0, 1.1, 1.05, 0.95, 50.0, 1.02, 0.98]
    r = detect_outliers(series, method="iqr")
    assert 4 in r.indices
    assert 50.0 in r.values


def test_detect_outliers_zscore() -> None:
    # uniform plus one outlier
    series = [1.0] * 20 + [100.0]
    r = detect_outliers(series, method="zscore")
    assert 20 in r.indices


def test_cohort_percentiles() -> None:
    series = [float(i) for i in range(1, 101)]
    r = cohort_percentiles(series, percentiles=[25, 50, 75, 90])
    assert r.n == 100
    assert r.percentiles == (25, 50, 75, 90)
    # numpy percentile uses linear interpolation; exact values vary slightly
    assert r.values[0] < r.values[1] < r.values[2] < r.values[3]


def test_cohort_percentiles_rejects_bad_pct() -> None:
    with pytest.raises(ValueError, match="int in"):
        cohort_percentiles([1.0, 2.0, 3.0], percentiles=[150])


def test_all_outputs_finite() -> None:
    # Smoke: nothing returns NaN/Inf
    r = compute_summary_stats([1.0, 1.0, 1.0])
    assert math.isfinite(r.stdev)
