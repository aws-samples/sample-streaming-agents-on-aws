"""Domain models for the agent service persistence layer.

These are the in-process shapes that `app.db` reads and writes. They mirror
the attribute layout in DynamoDB (Design §6.1) but are *not* wire types —
the SSE wire contract lives in `shared.types.python.sse`.

All dataclasses are frozen so callers cannot accidentally mutate a row
after it has been handed off to the DB layer. `tool_calls` is a tuple for
the same reason (plus hashability).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

Role = Literal["user", "assistant", "tool", "system"]


@dataclass(frozen=True)
class ToolCall:
    """One persisted tool invocation attached to a Message.

    `result_ref` is the inline JSON payload when the tool result fits in
    DynamoDB's 400 KB item budget, or an `s3://bucket/key` reference when
    the caller spilled the payload to S3 (Design §11).
    """

    name: str
    args: dict[str, Any] = field(default_factory=dict)
    result_ref: str = ""


@dataclass(frozen=True)
class Message:
    """A persisted row in the Messages table (Design §4.1)."""

    session_id: str
    created_at: str  # ISO-8601 UTC with millisecond precision
    message_id: str  # UUID v4, used for idempotent writes
    role: Role
    content: str
    tool_calls: tuple[ToolCall, ...] = ()
    tokens_in: int = 0
    tokens_out: int = 0
    ttl: int = 0  # epoch seconds, enforced by DDB TTL


@dataclass(frozen=True)
class Session:
    """A persisted row in the Sessions table (Design §4.1)."""

    session_id: str
    user_id: str
    use_case: str
    created_at: str
    metadata: dict[str, Any] = field(default_factory=dict)
    ttl: int = 0


@dataclass(frozen=True)
class MessagePersistResult:
    """Return type for `put_message` — lets callers branch on the idempotent
    duplicate case without catching an exception (Design §10.2).
    """

    status: Literal["written", "duplicate"]


__all__ = [
    "Message",
    "MessagePersistResult",
    "Role",
    "Session",
    "ToolCall",
]
