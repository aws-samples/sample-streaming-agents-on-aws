"""Property: persist_message is idempotent by message_id.

**Validates: Requirements 4.2, 9.2 (Design §10.2)**

Property statement: ∀ msg, k∈[1,10]. calling `put_message(msg)` k times
leaves exactly one row in the Messages table with that message_id, and all
calls after the first report `status="duplicate"`.
"""

from __future__ import annotations

import os
import time
import uuid
from collections.abc import Iterator

import boto3
import pytest
from boto3.dynamodb.conditions import Key
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st
from moto import mock_aws

from app import db
from app.models import Message


@pytest.fixture
def ddb_env() -> Iterator[None]:
    os.environ["SESSIONS_TABLE"] = "Sessions"
    os.environ["MESSAGES_TABLE"] = "Messages"
    os.environ.setdefault("AWS_ACCESS_KEY_ID", "testing")
    os.environ.setdefault("AWS_SECRET_ACCESS_KEY", "testing")
    os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")
    with mock_aws():
        ddb = boto3.resource("dynamodb")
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


@settings(
    max_examples=30,
    deadline=None,
    suppress_health_check=[HealthCheck.function_scoped_fixture],
)
@given(
    k=st.integers(min_value=1, max_value=10),
    content=st.text(min_size=1, max_size=50),
)
def test_put_message_idempotent(ddb_env: None, k: int, content: str) -> None:
    # Use a fresh uuid per example. Hypothesis replays the same example
    # during shrinking, and the moto table state persists across examples
    # inside a single function-scoped fixture — so we can't rely on the
    # hypothesis-generated inputs being unique across examples.
    sid = f"s-{uuid.uuid4()}"
    mid = f"m-{uuid.uuid4()}"
    msg = Message(
        session_id=sid,
        created_at="2024-01-01T00:00:00.000Z",
        message_id=mid,
        role="user",
        content=content,
        tool_calls=(),
        tokens_in=0,
        tokens_out=0,
        ttl=int(time.time()) + 86400,
    )

    statuses = [db.put_message(msg).status for _ in range(k)]
    assert statuses[0] == "written"
    assert all(s == "duplicate" for s in statuses[1:])

    table = boto3.resource("dynamodb").Table("Messages")
    resp = table.query(KeyConditionExpression=Key("session_id").eq(sid))
    items = resp.get("Items", [])
    matching = [it for it in items if it["message_id"] == mid]
    assert len(matching) == 1, f"expected 1 row with message_id, got {len(matching)}"
