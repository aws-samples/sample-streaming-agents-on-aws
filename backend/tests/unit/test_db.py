"""DynamoDB access layer tests against moto's in-memory mock."""

from __future__ import annotations

import os
import time
from collections.abc import Iterator

import boto3
import pytest
from moto import mock_aws

from app import db
from app.models import Message, Session, ToolCall


@pytest.fixture
def ddb_env() -> Iterator[None]:
    """Stand up both tables in a fresh moto mock + set env vars."""
    os.environ["SESSIONS_TABLE"] = "Sessions"
    os.environ["MESSAGES_TABLE"] = "Messages"
    # moto needs *some* credentials; make them deterministic.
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
        yield


def _mk_msg(sid: str, created_at: str, mid: str, content: str = "hi") -> Message:
    return Message(
        session_id=sid,
        created_at=created_at,
        message_id=mid,
        role="user",
        content=content,
        tool_calls=(),
        tokens_in=0,
        tokens_out=0,
        ttl=int(time.time()) + 86400,
    )


def test_put_and_get_session(ddb_env: None) -> None:
    s = Session(
        session_id="11111111-1111-1111-1111-111111111111",
        user_id="u1",
        use_case="demo",
        created_at="2024-01-01T00:00:00.000Z",
        metadata={"k": "v"},
        ttl=int(time.time()) + 86400,
    )
    db.put_session(s)
    got = db.get_session(s.session_id)
    assert got is not None
    assert got.user_id == "u1"
    assert got.metadata == {"k": "v"}


def test_get_session_missing(ddb_env: None) -> None:
    assert db.get_session("00000000-0000-0000-0000-000000000000") is None


def test_put_session_idempotent(ddb_env: None) -> None:
    s = Session(
        session_id="s-dup",
        user_id="u1",
        use_case="demo",
        created_at="2024-01-01T00:00:00.000Z",
    )
    db.put_session(s)
    # Second write with a different user_id should be a no-op (attribute_not_exists).
    s2 = Session(
        session_id="s-dup",
        user_id="u2",
        use_case="demo",
        created_at="2024-01-02T00:00:00.000Z",
    )
    db.put_session(s2)
    got = db.get_session("s-dup")
    assert got is not None
    assert got.user_id == "u1"  # first writer wins


def test_put_message_written_then_duplicate(ddb_env: None) -> None:
    msg = _mk_msg("s1", "2024-01-01T00:00:00.000Z", "m-1")
    assert db.put_message(msg).status == "written"
    # Replaying the exact same (session_id, created_at, message_id) is what
    # the idempotency contract is about — a retried client request.
    assert db.put_message(msg).status == "duplicate"


def test_query_messages_chronological(ddb_env: None) -> None:
    # Insert out of order; query should return them in chronological order.
    times = [
        "2024-01-01T00:00:00.003Z",
        "2024-01-01T00:00:00.001Z",
        "2024-01-01T00:00:00.005Z",
        "2024-01-01T00:00:00.002Z",
    ]
    for i, t in enumerate(times):
        db.put_message(_mk_msg("sX", t, f"m-{i}"))
    results = db.query_messages("sX", limit=10)
    assert [m.created_at for m in results] == sorted(times)


def test_query_messages_limit(ddb_env: None) -> None:
    for i in range(5):
        db.put_message(_mk_msg("sY", f"2024-01-01T00:00:00.{i:03d}Z", f"m-{i}"))
    results = db.query_messages("sY", limit=3)
    assert len(results) == 3
    # limit=3 returns the 3 most recent, chronologically.
    assert results[0].created_at == "2024-01-01T00:00:00.002Z"
    assert results[-1].created_at == "2024-01-01T00:00:00.004Z"


def test_put_message_rejects_oversized_inline(ddb_env: None) -> None:
    big = "x" * 310_000
    msg = _mk_msg("s1", "2024-01-01T00:00:00.000Z", "m-big", content=big)
    with pytest.raises(ValueError, match="too large"):
        db.put_message(msg)


def test_put_message_accepts_s3_ref_for_oversized(ddb_env: None) -> None:
    ref = "s3://bucket/" + "k" * 310_000
    msg = _mk_msg("s1", "2024-01-01T00:00:00.000Z", "m-ref", content=ref)
    assert db.put_message(msg).status == "written"


def test_message_tool_calls_roundtrip(ddb_env: None) -> None:
    msg = Message(
        session_id="sT",
        created_at="2024-01-01T00:00:00.000Z",
        message_id="m-t",
        role="assistant",
        content="done",
        tool_calls=(ToolCall(name="get_patient", args={"pid": "P-0001"}, result_ref="{}"),),
        tokens_in=10,
        tokens_out=20,
        ttl=int(time.time()) + 86400,
    )
    db.put_message(msg)
    got = db.query_messages("sT", limit=1)
    assert len(got) == 1
    assert got[0].tool_calls[0].name == "get_patient"
    assert got[0].tool_calls[0].args == {"pid": "P-0001"}
