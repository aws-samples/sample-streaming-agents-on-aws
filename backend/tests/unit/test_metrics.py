"""Unit tests for EMF metric emission (R8.3)."""

from __future__ import annotations

import io
import json
from contextlib import redirect_stdout

from app import metrics as metrics_mod


def _capture_emf(fn, *args, **kwargs) -> dict[str, object]:  # type: ignore[no-untyped-def]
    buf = io.StringIO()
    with redirect_stdout(buf):
        fn(*args, **kwargs)
    # There may be a trailing newline; grab the last non-empty line.
    line = next(line for line in reversed(buf.getvalue().splitlines()) if line.strip())
    return json.loads(line)


def test_emit_emf_shape_with_dimensions() -> None:
    record = _capture_emf(
        metrics_mod.emit_emf,
        "AgenticStreamingPattern/Agent",
        {"auth.denied": 1.0},
        dimensions={"reason": "bad_token"},
    )
    aws = record["_aws"]
    assert isinstance(aws, dict)
    cw_metrics = aws["CloudWatchMetrics"]
    assert isinstance(cw_metrics, list) and len(cw_metrics) == 1
    spec = cw_metrics[0]
    assert spec["Namespace"] == "AgenticStreamingPattern/Agent"
    # Dimensions is a list of dimension-name arrays
    assert spec["Dimensions"] == [["reason"]]
    metric_names = {m["Name"] for m in spec["Metrics"]}
    assert metric_names == {"auth.denied"}
    assert record["reason"] == "bad_token"
    assert record["auth.denied"] == 1.0


def test_record_first_token_latency_ms_uses_milliseconds_unit() -> None:
    record = _capture_emf(metrics_mod.record_first_token_latency_ms, 123.456)
    aws = record["_aws"]
    assert isinstance(aws, dict)
    metrics_list = aws["CloudWatchMetrics"][0]["Metrics"]
    assert metrics_list == [{"Name": "first_token_latency_ms", "Unit": "Milliseconds"}]
    assert record["first_token_latency_ms"] == 123.456


def test_record_tokens_emits_both_in_and_out() -> None:
    record = _capture_emf(metrics_mod.record_tokens, 42, 100)
    metric_names = {m["Name"] for m in record["_aws"]["CloudWatchMetrics"][0]["Metrics"]}
    assert metric_names == {"tokens_in", "tokens_out"}
    assert record["tokens_in"] == 42.0
    assert record["tokens_out"] == 100.0


def test_record_auth_denied_has_reason_dimension() -> None:
    record = _capture_emf(metrics_mod.record_auth_denied, "clock_skew")
    assert record["_aws"]["CloudWatchMetrics"][0]["Dimensions"] == [["reason"]]
    assert record["reason"] == "clock_skew"
    assert record["auth.denied"] == 1.0
