"""DynamoDB access layer.

Generic Session + Message helpers used by the streaming engine. Demo-specific
retrieval tools (Patients, SymptomEntries, etc.) live in `config/tools.py` and
build their own queries — `db.py` deliberately stays out of domain knowledge
(Design §3.4, the "two files" contract).

The module reads table names from the environment on first access so tests can
stand up fake tables (e.g. via moto) and set env vars before importing `db`.
Missing env vars raise `RuntimeError` eagerly — silent None-returns from
`os.getenv` are the #1 source of "why is my Lambda writing to the wrong table"
incidents.
"""

from __future__ import annotations

import os
from dataclasses import asdict
from typing import TYPE_CHECKING, Any, cast

import boto3
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError

from .models import Message, MessagePersistResult, Session, ToolCall

if TYPE_CHECKING:  # pragma: no cover — import-only typing
    from mypy_boto3_dynamodb.service_resource import Table
else:
    Table = Any  # runtime alias

# Hard cap per Design §7.3 / §11 — keeps the row within the 400 KB item budget
# after envelope overhead; bigger payloads must be spilled to S3 by the caller.
_INLINE_CONTENT_LIMIT_BYTES = 300_000
_S3_PREFIX = "s3://"


def _require_env(name: str) -> str:
    value = os.getenv(name)
    if not value:
        raise RuntimeError(
            f"environment variable {name!r} is required but unset; "
            "refusing to start rather than silently writing to the wrong table",
        )
    return value


def _resource() -> Any:
    """Return a boto3 DynamoDB resource. Separated so tests can patch."""
    return boto3.resource("dynamodb")


def _sessions_table() -> Table:
    return cast(Table, _resource().Table(_require_env("SESSIONS_TABLE")))


def _messages_table() -> Table:
    return cast(Table, _resource().Table(_require_env("MESSAGES_TABLE")))


# --------------------------------------------------------------------------- #
# Sessions                                                                    #
# --------------------------------------------------------------------------- #


def get_session(session_id: str) -> Session | None:
    """Return the Session row or None if it doesn't exist."""
    resp = _sessions_table().get_item(Key={"session_id": session_id})
    item = resp.get("Item")
    if item is None:
        return None
    return Session(
        session_id=str(item["session_id"]),
        user_id=str(item["user_id"]),
        use_case=str(item.get("use_case", "")),
        created_at=str(item.get("created_at", "")),
        metadata=dict(item.get("metadata", {}) or {}),
        ttl=int(item.get("ttl", 0) or 0),
    )


def put_session(session: Session) -> None:
    """Create a session row. Idempotent on `session_id` — a concurrent second
    caller that races us on creation will find their ConditionalCheckFailed
    swallowed; the first writer wins.
    """
    try:
        _sessions_table().put_item(
            Item=asdict(session),
            ConditionExpression="attribute_not_exists(session_id)",
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "ConditionalCheckFailedException":
            # Already exists — treat as success per idempotency contract.
            return
        raise


# --------------------------------------------------------------------------- #
# Messages                                                                    #
# --------------------------------------------------------------------------- #


def _message_from_item(item: dict[str, Any]) -> Message:
    raw_calls = item.get("tool_calls", []) or []
    tool_calls = tuple(
        ToolCall(
            name=str(rc.get("name", "")),
            args=dict(rc.get("args", {}) or {}),
            result_ref=str(rc.get("result_ref", "")),
        )
        for rc in raw_calls
    )
    return Message(
        session_id=str(item["session_id"]),
        created_at=str(item["created_at"]),
        message_id=str(item["message_id"]),
        role=cast(Any, str(item["role"])),
        content=str(item.get("content", "")),
        tool_calls=tool_calls,
        tokens_in=int(item.get("tokens_in", 0) or 0),
        tokens_out=int(item.get("tokens_out", 0) or 0),
        ttl=int(item.get("ttl", 0) or 0),
    )


def query_messages(session_id: str, limit: int = 20) -> list[Message]:
    """Return up to `limit` messages for the session, oldest-first.

    Internally we query DESC (to get the most recent N efficiently even for
    long sessions) then reverse before handing back to the caller — callers
    want chronological context to feed the LLM.
    """
    if limit <= 0:
        raise ValueError("limit must be positive")
    resp = _messages_table().query(
        KeyConditionExpression=Key("session_id").eq(session_id),
        ScanIndexForward=False,
        Limit=limit,
    )
    items = resp.get("Items", []) or []
    return [_message_from_item(it) for it in reversed(items)]


def put_message(msg: Message) -> MessagePersistResult:
    """Persist a message idempotently.

    Uses `attribute_not_exists(message_id)` so replays from a retried request
    collapse into a single row (Design §10.2). On duplicate we return
    `status="duplicate"` rather than raising — callers frequently want to
    surface "already applied" as a success.

    Enforces the inline-content size limit. Content larger than 300 KB must
    be uploaded to S3 by the caller first; we only accept a reference here.
    """
    content_bytes = len(msg.content.encode("utf-8"))
    if content_bytes > _INLINE_CONTENT_LIMIT_BYTES and not msg.content.startswith(_S3_PREFIX):
        raise ValueError(
            f"content too large ({content_bytes} bytes); upload to S3 first "
            "and store the s3:// reference",
        )

    item: dict[str, Any] = {
        "session_id": msg.session_id,
        "created_at": msg.created_at,
        "message_id": msg.message_id,
        "role": msg.role,
        "content": msg.content,
        "tool_calls": [asdict(tc) for tc in msg.tool_calls],
        "tokens_in": msg.tokens_in,
        "tokens_out": msg.tokens_out,
        "ttl": msg.ttl,
    }
    try:
        _messages_table().put_item(
            Item=item,
            ConditionExpression="attribute_not_exists(message_id)",
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return MessagePersistResult(status="duplicate")
        raise
    return MessagePersistResult(status="written")


__all__ = [
    "get_session",
    "put_message",
    "put_session",
    "query_messages",
]
