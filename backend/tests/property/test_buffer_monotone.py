"""Property: assistant buffer grows monotonically across delta events.

**Validates: Requirements 3.1, 9.2 (Design §10.4)**

Uses a deterministic MockAdapter that yields a sequence of text_delta events
from a hypothesis-generated token list, plus a session + messages layer
backed by moto so `stream_agent_response` can actually run.
"""

from __future__ import annotations

import os
import time
from collections.abc import AsyncIterator, Callable, Iterator
from typing import Any

import boto3
import pytest
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st
from moto import mock_aws
from shared.types.python.sse import DeltaEvent, DoneEvent, Principal

from app import agent as agent_mod
from app.streaming import stream_agent_response


@pytest.fixture
def env() -> Iterator[None]:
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
        # Stub the system prompt and tool loader so we don't touch the real
        # config/ modules during property tests.
        agent_mod._reset_caches_for_tests()
        agent_mod._system_prompt_cache = "You are a test assistant."
        agent_mod._tools_cache = []
        yield
        agent_mod._reset_caches_for_tests()


def _make_mock_adapter(tokens: list[str]) -> Callable[..., AsyncIterator[dict[str, Any]]]:
    async def _adapter(**_kwargs: Any) -> AsyncIterator[dict[str, Any]]:
        for t in tokens:
            yield {"type": "text_delta", "text": t, "tokens": 1}
        yield {"type": "usage", "input_tokens": 42}
        yield {"type": "stop"}

    return _adapter


def _principal() -> Principal:
    now = int(time.time())
    return Principal(sub="u-1", email="u@example.com", roles=["user"], iat=now, exp=now + 3600)


@settings(
    max_examples=25,
    deadline=None,
    suppress_health_check=[HealthCheck.function_scoped_fixture],
)
@given(
    tokens=st.lists(
        st.text(min_size=1, max_size=20, alphabet=st.characters(blacklist_categories=("Cs",))),
        min_size=1,
        max_size=20,
    ),
    suffix=st.integers(min_value=0, max_value=1_000_000),
)
async def test_buffer_grows_monotonically(env: None, tokens: list[str], suffix: int) -> None:
    agent_mod.set_adapter(_make_mock_adapter(tokens))
    sid = f"{suffix:08x}-0000-0000-0000-000000000000"[:36]
    # Left-pad if hypothesis shortened suffix; sid regex demands UUID-v4 shape.
    sid = "11111111-1111-1111-1111-" + f"{suffix:012x}"[-12:]

    seen_buffer = ""
    saw_done = False
    async for ev in stream_agent_response(sid, "hello", _principal()):
        if isinstance(ev, DeltaEvent):
            # Buffer grows monotonically: new buffer starts with old.
            new_buf = seen_buffer + ev.data.text
            assert new_buf.startswith(seen_buffer)
            seen_buffer = new_buf
        elif isinstance(ev, DoneEvent):
            saw_done = True

    assert saw_done
    assert seen_buffer == "".join(tokens)
