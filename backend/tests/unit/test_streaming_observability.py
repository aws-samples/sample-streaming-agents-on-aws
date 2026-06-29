"""Unit tests for Phase 8 observability wiring in `stream_agent_response`.

Verifies that:
 - tool_call_start / tool_call_end structured logs carry args_hash +
   result_size_bytes + duration_ms + status, and never the raw args.
 - first_token_latency_ms, tokens_in/out, tool_calls_per_turn EMF metrics
   are emitted per turn.
"""

from __future__ import annotations

import io
import json
import logging
import os
import time
from collections.abc import AsyncIterator, Iterator
from contextlib import redirect_stdout
from typing import Any

import boto3
import pytest
from moto import mock_aws
from shared.types.python.sse import Principal

from app import agent as agent_mod
from app.logging_config import configure_logging
from app.streaming import stream_agent_response


@pytest.fixture
def _env() -> Iterator[None]:
    os.environ["SESSIONS_TABLE"] = "Sessions"
    os.environ["MESSAGES_TABLE"] = "Messages"
    os.environ["BEDROCK_MODEL_ARN"] = "arn:aws:bedrock:us-east-1::foundation-model/test"
    os.environ.setdefault("AWS_ACCESS_KEY_ID", "testing")
    os.environ.setdefault("AWS_SECRET_ACCESS_KEY", "testing")
    os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")
    with mock_aws():
        ddb = boto3.resource("dynamodb")
        ddb.create_table(
            TableName="Sessions",
            KeySchema=[{"AttributeName": "session_id", "KeyType": "HASH"}],
            AttributeDefinitions=[{"AttributeName": "session_id", "AttributeType": "S"}],
            BillingMode="PAY_PER_REQUEST",
        )
        ddb.create_table(
            TableName="Messages",
            KeySchema=[
                {"AttributeName": "session_id", "KeyType": "HASH"},
                {"AttributeName": "created_at", "KeyType": "RANGE"},
            ],
            AttributeDefinitions=[
                {"AttributeName": "session_id", "AttributeType": "S"},
                {"AttributeName": "created_at", "AttributeType": "S"},
            ],
            BillingMode="PAY_PER_REQUEST",
        )
        agent_mod._reset_caches_for_tests()
        agent_mod._system_prompt_cache = "You are a test assistant."
        agent_mod._tools_cache = []
        yield
        agent_mod._reset_caches_for_tests()


def _principal() -> Principal:
    now = int(time.time())
    return Principal(sub="u-1", email="u@example.com", roles=["user"], iat=now, exp=now + 3600)


def _sid() -> str:
    return "11111111-1111-1111-1111-111111111111"


async def _adapter_with_one_tool_call(
    **_kwargs: Any,
) -> AsyncIterator[dict[str, Any]]:
    yield {"type": "text_delta", "text": "hello", "tokens": 1}
    yield {
        "type": "tool_use_start",
        "name": "get_patient",
        "args": {"patient_id": "P-0042", "secret": "do-not-log"},
    }
    yield {
        "type": "tool_use_result",
        "name": "get_patient",
        "result": {"patient_id": "P-0042", "age": 9},
    }
    yield {"type": "text_delta", "text": " world", "tokens": 1}
    yield {"type": "usage", "input_tokens": 42}
    yield {"type": "stop"}


@pytest.mark.asyncio
async def test_tool_call_logs_include_hash_and_size_not_args(
    _env: None,
    caplog: pytest.LogCaptureFixture,
) -> None:
    configure_logging()
    agent_mod.set_adapter(_adapter_with_one_tool_call)

    # caplog captures records before the JSON formatter runs — assert on
    # the `extra` dict attached to each record.
    with caplog.at_level(logging.INFO, logger="app.streaming"):
        events = []
        async for ev in stream_agent_response(_sid(), "hi", _principal()):
            events.append(ev)

    start_records = [r for r in caplog.records if getattr(r, "event", None) == "tool_call_start"]
    end_records = [r for r in caplog.records if getattr(r, "event", None) == "tool_call_end"]
    assert len(start_records) == 1, f"expected 1 tool_call_start record, got {len(start_records)}"
    assert len(end_records) == 1

    start = start_records[0]
    assert start.tool_name == "get_patient"  # type: ignore[attr-defined]
    assert hasattr(start, "args_hash")
    args_hash = start.args_hash  # type: ignore[attr-defined]
    assert isinstance(args_hash, str) and len(args_hash) == 16
    # Raw arg values must never be logged — neither in the formatted message
    # nor as attributes on the LogRecord.
    formatted = start.getMessage()
    assert "P-0042" not in formatted
    assert "do-not-log" not in formatted
    for attr in ("patient_id", "secret"):
        assert not hasattr(start, attr), f"tool_call_start must not carry raw {attr}"

    end = end_records[0]
    assert end.tool_name == "get_patient"  # type: ignore[attr-defined]
    assert end.status == "ok"  # type: ignore[attr-defined]
    assert end.result_size_bytes > 0  # type: ignore[attr-defined]
    assert end.duration_ms >= 0.0  # type: ignore[attr-defined]


@pytest.mark.asyncio
async def test_emf_metrics_emitted_per_turn(_env: None) -> None:
    configure_logging()
    agent_mod.set_adapter(_adapter_with_one_tool_call)

    buf = io.StringIO()
    with redirect_stdout(buf):
        async for _ev in stream_agent_response(_sid(), "hi", _principal()):
            pass

    lines = [line for line in buf.getvalue().splitlines() if line.strip()]
    emf_records: list[dict[str, object]] = []
    for line in lines:
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if isinstance(record, dict) and "_aws" in record:
            emf_records.append(record)

    metric_names_seen: set[str] = set()
    for record in emf_records:
        for spec in record["_aws"]["CloudWatchMetrics"]:  # type: ignore[index]
            for m in spec["Metrics"]:  # type: ignore[index]
                metric_names_seen.add(m["Name"])

    assert "first_token_latency_ms" in metric_names_seen
    assert "tokens_in" in metric_names_seen
    assert "tokens_out" in metric_names_seen
    assert "tool_calls_per_turn" in metric_names_seen
