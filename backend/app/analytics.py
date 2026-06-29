"""Tier-2 analytics tools (Design §7.5).

Every function here is called by the LLM as a Strands tool. The cardinal rule
from the system prompt is: the model does not do arithmetic; it calls these
functions. That means two non-negotiables per function:

1. Strict, explicit input validation with clear `ValueError` messages — the
   model may pass malformed data and we want a diagnostic, not an Inf/NaN.
2. No NaN / Inf ever returned — downstream the value is streamed into a user
   face.

Most of the actual statistics come from scipy/numpy; our job is to constrain
the input space and shape the output into a stable dataclass.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

import numpy as np
from scipy import stats as sp_stats

# --------------------------------------------------------------------------- #
# Result types                                                                #
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class TrendResult:
    """Trend over a time-indexed series.

    For linear_regression: slope, intercept, r_squared are populated.
    For mann_kendall: only `tau_or_slope`, `p_value`, `n` meaningful;
    slope/intercept/r_squared are None.
    """

    method: Literal["linear_regression", "mann_kendall"]
    n: int
    p_value: float
    slope: float | None = None
    intercept: float | None = None
    r_squared: float | None = None
    tau: float | None = None


@dataclass(frozen=True)
class SummaryStats:
    n: int
    mean: float
    median: float
    stdev: float
    min: float
    max: float


@dataclass(frozen=True)
class WindowComparison:
    test: Literal["welch_t"]
    n_a: int
    n_b: int
    statistic: float
    p_value: float
    effect_size: float  # Cohen's d


@dataclass(frozen=True)
class Correlation:
    method: Literal["pearson", "spearman"]
    n: int
    coefficient: float
    p_value: float


@dataclass(frozen=True)
class OutlierResult:
    method: Literal["iqr", "zscore"]
    indices: tuple[int, ...]
    values: tuple[float, ...]


@dataclass(frozen=True)
class PercentileTable:
    percentiles: tuple[int, ...]
    values: tuple[float, ...]
    n: int


# --------------------------------------------------------------------------- #
# Validation helpers                                                          #
# --------------------------------------------------------------------------- #


def _check_finite(values: Sequence[float], name: str) -> None:
    for i, v in enumerate(values):
        if not isinstance(v, (int, float)) or isinstance(v, bool):
            raise ValueError(f"{name}[{i}] must be numeric, got {type(v).__name__}")
        if not math.isfinite(float(v)):
            raise ValueError(f"{name}[{i}] = {v} is not finite (NaN/Inf not permitted)")


def _finite(x: float) -> float:
    """Return x, raising if non-finite — protects the return contract."""
    if not math.isfinite(x):
        raise ValueError(f"computation produced non-finite value: {x}")
    return float(x)


# --------------------------------------------------------------------------- #
# compute_trend                                                               #
# --------------------------------------------------------------------------- #


def compute_trend(
    series: Sequence[tuple[str, float]],
    method: Literal["linear_regression", "mann_kendall"] = "linear_regression",
) -> TrendResult:
    """Fit a trend to a time-indexed `(iso_datetime, value)` series.

    The x-axis is the *index* of each sample (0..n-1). This is intentional:
    we don't want to parse the timestamp strings here, and the index is
    monotonic as long as the caller passes the series in chronological order.
    Mann-Kendall is non-parametric and doesn't care about spacing; linear
    regression against index is a reasonable approximation for evenly-spaced
    series like daily ACT scores.
    """
    if len(series) < 3:
        raise ValueError(f"compute_trend requires at least 3 points, got {len(series)}")
    if method not in ("linear_regression", "mann_kendall"):
        raise ValueError(f"unknown method {method!r}")

    ys = [pt[1] for pt in series]
    _check_finite(ys, "series values")

    if method == "linear_regression":
        xs = np.arange(len(series), dtype=float)
        y_arr = np.asarray(ys, dtype=float)
        # linregress is deterministic and returns r (not r²); we square it.
        result = sp_stats.linregress(xs, y_arr)
        slope = _finite(float(result.slope))
        intercept = _finite(float(result.intercept))
        r_squared = _finite(float(result.rvalue) ** 2)
        p_value = _finite(float(result.pvalue))
        return TrendResult(
            method="linear_regression",
            n=len(series),
            p_value=p_value,
            slope=slope,
            intercept=intercept,
            r_squared=r_squared,
        )

    # mann_kendall — use kendalltau against the index as the rank variable.
    xs_mk = np.arange(len(series), dtype=float)
    y_arr = np.asarray(ys, dtype=float)
    tau_result = sp_stats.kendalltau(xs_mk, y_arr)
    tau = _finite(float(tau_result.statistic))
    p_value = _finite(float(tau_result.pvalue))
    return TrendResult(
        method="mann_kendall",
        n=len(series),
        p_value=p_value,
        tau=tau,
    )


# --------------------------------------------------------------------------- #
# compute_summary_stats                                                       #
# --------------------------------------------------------------------------- #


def compute_summary_stats(series: Sequence[float]) -> SummaryStats:
    """Return mean/median/stdev/min/max/n over a non-empty finite series."""
    if len(series) < 1:
        raise ValueError("compute_summary_stats requires at least 1 point")
    _check_finite(series, "series")
    arr = np.asarray(series, dtype=float)
    # ddof=0 is the population stdev; for n=1 numpy returns 0.0 which is
    # what we want (undefined → 0 by convention, and still finite).
    stdev = float(arr.std(ddof=0))
    return SummaryStats(
        n=int(arr.size),
        mean=_finite(float(arr.mean())),
        median=_finite(float(np.median(arr))),
        stdev=_finite(stdev),
        min=_finite(float(arr.min())),
        max=_finite(float(arr.max())),
    )


# --------------------------------------------------------------------------- #
# compare_windows                                                             #
# --------------------------------------------------------------------------- #


def compare_windows(
    series_a: Sequence[float],
    series_b: Sequence[float],
    test: Literal["welch_t"] = "welch_t",
) -> WindowComparison:
    """Welch's t-test between two windows. Reports t, p, and Cohen's d."""
    if test != "welch_t":
        raise ValueError(f"unknown test {test!r}")
    if len(series_a) < 2 or len(series_b) < 2:
        raise ValueError("compare_windows requires n >= 2 in each series")
    _check_finite(series_a, "series_a")
    _check_finite(series_b, "series_b")

    a = np.asarray(series_a, dtype=float)
    b = np.asarray(series_b, dtype=float)
    result = sp_stats.ttest_ind(a, b, equal_var=False)

    # Cohen's d with pooled SD (Welch variant uses separate variances, but
    # Cohen's d is conventionally reported with a pooled-SD denominator).
    mean_diff = float(a.mean()) - float(b.mean())
    pooled_var = (float(a.var(ddof=1)) + float(b.var(ddof=1))) / 2.0
    if pooled_var == 0.0:
        effect = 0.0 if mean_diff == 0.0 else math.copysign(float("inf"), mean_diff)
        # Guard the contract: never return inf.
        effect = 0.0 if not math.isfinite(effect) else effect
    else:
        effect = _finite(mean_diff / math.sqrt(pooled_var))

    return WindowComparison(
        test="welch_t",
        n_a=int(a.size),
        n_b=int(b.size),
        statistic=_finite(float(result.statistic)),
        p_value=_finite(float(result.pvalue)),
        effect_size=effect,
    )


# --------------------------------------------------------------------------- #
# correlate                                                                   #
# --------------------------------------------------------------------------- #


def correlate(
    series_a: Sequence[float],
    series_b: Sequence[float],
    method: Literal["pearson", "spearman"] = "pearson",
) -> Correlation:
    if method not in ("pearson", "spearman"):
        raise ValueError(f"unknown correlation method {method!r}")
    if len(series_a) != len(series_b):
        raise ValueError(
            f"correlate requires same-length series, got {len(series_a)} vs {len(series_b)}",
        )
    if len(series_a) < 3:
        raise ValueError("correlate requires at least 3 points")
    _check_finite(series_a, "series_a")
    _check_finite(series_b, "series_b")

    a = np.asarray(series_a, dtype=float)
    b = np.asarray(series_b, dtype=float)
    if method == "pearson":
        coef, p = sp_stats.pearsonr(a, b)
    else:
        coef, p = sp_stats.spearmanr(a, b)
    return Correlation(
        method=method,
        n=int(a.size),
        coefficient=_finite(float(coef)),
        p_value=_finite(float(p)),
    )


# --------------------------------------------------------------------------- #
# detect_outliers                                                             #
# --------------------------------------------------------------------------- #


def detect_outliers(
    series: Sequence[float],
    method: Literal["iqr", "zscore"] = "iqr",
) -> OutlierResult:
    if method not in ("iqr", "zscore"):
        raise ValueError(f"unknown outlier method {method!r}")
    if len(series) < 4:
        raise ValueError("detect_outliers requires at least 4 points")
    _check_finite(series, "series")

    arr = np.asarray(series, dtype=float)
    if method == "iqr":
        q1 = float(np.percentile(arr, 25))
        q3 = float(np.percentile(arr, 75))
        iqr = q3 - q1
        lo = q1 - 1.5 * iqr
        hi = q3 + 1.5 * iqr
        mask = (arr < lo) | (arr > hi)
    else:
        mean = float(arr.mean())
        std = float(arr.std(ddof=0))
        if std == 0.0:
            mask = np.zeros_like(arr, dtype=bool)
        else:
            z = (arr - mean) / std
            mask = np.abs(z) > 3.0

    indices = tuple(int(i) for i in np.flatnonzero(mask).tolist())
    values = tuple(_finite(float(arr[i])) for i in indices)
    return OutlierResult(method=method, indices=indices, values=values)


# --------------------------------------------------------------------------- #
# cohort_percentiles                                                          #
# --------------------------------------------------------------------------- #


def cohort_percentiles(
    series: Sequence[float],
    percentiles: Sequence[int] = (25, 50, 75, 90),
) -> PercentileTable:
    if len(series) < 1:
        raise ValueError("cohort_percentiles requires at least 1 point")
    if not percentiles:
        raise ValueError("percentiles must be non-empty")
    for p in percentiles:
        if not isinstance(p, int) or isinstance(p, bool) or not (0 <= p <= 100):
            raise ValueError(f"percentile {p!r} must be int in [0, 100]")
    _check_finite(series, "series")

    arr = np.asarray(series, dtype=float)
    values = tuple(_finite(float(np.percentile(arr, p))) for p in percentiles)
    return PercentileTable(
        percentiles=tuple(int(p) for p in percentiles),
        values=values,
        n=int(arr.size),
    )


__all__ = [
    "Correlation",
    "OutlierResult",
    "PercentileTable",
    "SummaryStats",
    "TrendResult",
    "WindowComparison",
    "cohort_percentiles",
    "compare_windows",
    "compute_summary_stats",
    "compute_trend",
    "correlate",
    "detect_outliers",
]
