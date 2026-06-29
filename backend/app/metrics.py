"""CloudWatch Embedded Metric Format (EMF) emitters (R8.3).

EMF lets us publish a CloudWatch metric by logging a structured JSON line
to stdout — no boto3 round-trip, no IAM permission needed. CloudWatch Logs
parses the `_aws.CloudWatchMetrics` envelope and extracts the metric.

One namespace for the whole agent service: `AgenticStreamingPattern/Agent`.
Emitters below are thin wrappers over `emit_emf` so call sites stay
readable (`record_first_token_latency_ms(ms)` > hand-rolled EMF dict).

Keep dimension cardinality bounded — CloudWatch charges per unique set of
dimensions. `reason` for `auth.denied` is deliberately constrained to a
small enum upstream (see `auth.DenyReason`).
"""

from __future__ import annotations

import contextlib
import json
import time
from typing import Final

NAMESPACE: Final[str] = "AgenticStreamingPattern/Agent"


def emit_emf(
    namespace: str,
    metrics: dict[str, float],
    dimensions: dict[str, str] | None = None,
    unit: str = "Count",
) -> None:
    """Emit one EMF line to stdout. Best-effort — if stdout is gone
    (closed test harness etc.) we swallow; observability must never
    shadow the caller's work.

    All metrics in one EMF line share the same namespace + dimension set
    and the same unit. Multiple metric names in a single call become a
    multi-metric record (CloudWatch supports this shape).
    """
    dims = dimensions or {}
    dim_names = list(dims.keys())
    payload: dict[str, object] = {
        "_aws": {
            "Timestamp": int(time.time() * 1000),
            "CloudWatchMetrics": [
                {
                    "Namespace": namespace,
                    # EMF dimension sets: list of dimension-name arrays. Empty
                    # dimension list = metric without dimensions.
                    "Dimensions": [dim_names] if dim_names else [[]],
                    "Metrics": [{"Name": name, "Unit": unit} for name in metrics],
                },
            ],
        },
    }
    for dk, dv in dims.items():
        payload[dk] = dv
    for mk, mv in metrics.items():
        payload[mk] = mv
    with contextlib.suppress(OSError, ValueError):  # pragma: no cover — best-effort
        print(json.dumps(payload), flush=True)  # noqa: T201 — intentional EMF sink


# --------------------------------------------------------------------------- #
# Convenience wrappers — keep call sites short                                #
# --------------------------------------------------------------------------- #


def record_first_token_latency_ms(ms: float) -> None:
    """Time from `stream_agent_response` entry to the first delta event yielded.
    Dashboards show p50 / p95 / p99."""
    emit_emf(NAMESPACE, {"first_token_latency_ms": float(ms)}, unit="Milliseconds")


def record_tokens(tokens_in: int, tokens_out: int) -> None:
    """Per-turn token usage. Emitted at stream end."""
    emit_emf(
        NAMESPACE,
        {"tokens_in": float(tokens_in), "tokens_out": float(tokens_out)},
        unit="Count",
    )


def record_tool_calls_per_turn(n: int) -> None:
    """Tool-call count for the turn that just finished."""
    emit_emf(NAMESPACE, {"tool_calls_per_turn": float(n)}, unit="Count")


def record_bedrock_throttle() -> None:
    """One Bedrock throttle event. Sum over 1 min feeds the alarm."""
    emit_emf(NAMESPACE, {"bedrock_throttles": 1.0}, unit="Count")


def record_ddb_throttle() -> None:
    """One DynamoDB throttle event. Sum over 1 min feeds the alarm."""
    emit_emf(NAMESPACE, {"ddb_throttles": 1.0}, unit="Count")


def record_auth_denied(reason: str) -> None:
    """One auth rejection with a cardinality-capped reason dimension.

    Callers must pass one of the values from `auth.DenyReason` — any other
    string would inflate CloudWatch cardinality and cost. Not validated
    here to keep the call path cheap; validation is upstream.
    """
    emit_emf(
        NAMESPACE,
        {"auth.denied": 1.0},
        dimensions={"reason": reason},
        unit="Count",
    )


__all__ = [
    "NAMESPACE",
    "emit_emf",
    "record_auth_denied",
    "record_bedrock_throttle",
    "record_ddb_throttle",
    "record_first_token_latency_ms",
    "record_tokens",
    "record_tool_calls_per_turn",
]
