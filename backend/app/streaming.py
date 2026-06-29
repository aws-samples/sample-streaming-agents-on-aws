"""Agent-side streaming driver (Design §7.2, §8.1).

Orchestrates one turn:

1. Authorize the session for this principal (create-if-missing, 403 on
   ownership mismatch).
2. Persist the user message *before* starting the model stream. If the model
   stream fails, the user message still exists for retry/audit.
3. Load the last 20 messages as context.
4. Drive the Strands adapter; translate each normalized event into the SSE
   discriminated union from `shared.types.python.sse`.
5. Persist the assistant message — including partials on error, flagged via
   a `truncated_flag` map inside `tool_calls` (Design §11 — avoids a schema
   change on the Messages table for v1).
6. Emit the terminal `done` event.

The SSE keepalive (15 s comment frames) is configured at the FastAPI route
via `EventSourceResponse(ping=15)`. This function just yields `SseEvent`
objects; the transport layer serializes them.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import time
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any, cast

from shared.types.python.sse import (
    DeltaEvent,
    DoneEvent,
    ErrorEvent,
    ErrorEventCode,
    Principal,
    SseEvent,
    ToolCallEvent,
    ToolResultEvent,
)

from . import agent as agent_mod
from . import db
from . import metrics as metrics_mod
from .models import Message, Session, ToolCall

logger = logging.getLogger(__name__)

_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_MAX_USER_MESSAGE_LEN = 16_384
_DEFAULT_TTL_DAYS = 30
_DEFAULT_USE_CASE = "healthcare-asthma"


def _now_iso_ms() -> str:
    """ISO-8601 UTC with millisecond precision — matches SK format in DDB."""
    now = datetime.now(UTC)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


def _default_ttl() -> int:
    return int(time.time()) + _DEFAULT_TTL_DAYS * 86_400


def _err(code: ErrorEventCode, message: str) -> ErrorEvent:
    return ErrorEvent(data={"code": code, "message": message})


def _delta(text: str) -> DeltaEvent:
    return DeltaEvent(data={"text": text})


def _tool_call(name: str, args: dict[str, Any]) -> ToolCallEvent:
    return ToolCallEvent(data={"name": name, "args": args})


def _tool_result(name: str, result: Any) -> ToolResultEvent:
    # Keep the summary short — this is user-facing and the LLM already has the
    # full payload in its own context.
    summary = str(result)
    if len(summary) > 500:
        summary = summary[:497] + "..."
    return ToolResultEvent(data={"name": name, "result_summary": summary})


def _done(message_id: str, tokens_in: int, tokens_out: int) -> DoneEvent:
    return DoneEvent(
        data={
            "message_id": message_id,
            "tokens_in": tokens_in,
            "tokens_out": tokens_out,
        },
    )


def _hash_args(args: dict[str, Any]) -> str:
    """sha256 hex (first 16 chars) of a canonical JSON dump of the tool
    args. The hash is a stable correlation key in logs — the raw args
    values are NEVER logged verbatim because they can contain PHI /
    sensitive identifiers (Design §9.3, R8.2).
    """
    try:
        canonical = json.dumps(args, sort_keys=True, default=str)
    except (TypeError, ValueError):
        canonical = repr(args)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]


def _result_size_bytes(result: Any) -> int:
    """Approximate byte size of a tool result for log visibility. Used for
    spotting runaway payloads in ops; not a hard bound.
    """
    try:
        return len(json.dumps(result, default=str).encode("utf-8"))
    except (TypeError, ValueError):
        return len(str(result).encode("utf-8"))


async def _persist_assistant(  # noqa: PLR0913 — explicit named params beat a bag-of-fields object
    session_id: str,
    message_id: str,
    buffer: str,
    tokens_in: int,
    tokens_out: int,
    truncated: bool,
) -> None:
    """Persist the assistant message at stream end (or partial on failure).

    `truncated` is encoded as a synthetic ToolCall with name `truncated_flag`
    — the Messages schema doesn't have a dedicated boolean and we're avoiding
    a schema change in v1 (Design §11). Downstream consumers look for a
    tool_call with `name == "truncated_flag"` to detect partials.
    """
    tool_calls: tuple[ToolCall, ...] = ()
    if truncated:
        tool_calls = (ToolCall(name="truncated_flag", args={"value": True}, result_ref=""),)

    msg = Message(
        session_id=session_id,
        created_at=_now_iso_ms(),
        message_id=message_id,
        role="assistant",
        content=buffer,
        tool_calls=tool_calls,
        tokens_in=tokens_in,
        tokens_out=tokens_out,
        ttl=_default_ttl(),
    )
    try:
        db.put_message(msg)
    except Exception:
        # Logging is intentional — failing to persist the assistant message
        # means the next turn loses context. We don't re-raise here because
        # the client connection is already dead at this point on many error
        # paths, and we want the done/error event to still flush.
        logger.exception("put_assistant_failed", extra={"session_id": session_id})


async def stream_agent_response(  # noqa: PLR0912, PLR0915 — the orchestration function inherently has many branches; see Design §8.1 flow
    session_id: str,
    user_message: str,
    principal: Principal,
) -> AsyncIterator[SseEvent]:
    """Drive one agent turn end-to-end. See module docstring."""
    # Preconditions — Design §7.2.
    if not _UUID_RE.match(session_id):
        yield _err("bad_request", "session_id must be a UUID v4")
        return
    if not (1 <= len(user_message) <= _MAX_USER_MESSAGE_LEN):
        yield _err("bad_request", f"message length must be 1..{_MAX_USER_MESSAGE_LEN}")
        return

    # --- Step 1: Authorize session for this principal. -----------------------
    existing = db.get_session(session_id)
    if existing is None:
        new_session = Session(
            session_id=session_id,
            user_id=principal.sub,
            use_case=_DEFAULT_USE_CASE,
            created_at=_now_iso_ms(),
            metadata={},
            ttl=_default_ttl(),
        )
        db.put_session(new_session)
    elif existing.user_id != principal.sub:
        yield _err("forbidden", "session does not belong to caller")
        return

    # --- Step 2: Persist the user message first. -----------------------------
    user_msg = Message(
        session_id=session_id,
        created_at=_now_iso_ms(),
        message_id=str(uuid.uuid4()),
        role="user",
        content=user_message,
        tool_calls=(),
        tokens_in=0,
        tokens_out=0,
        ttl=_default_ttl(),
    )
    try:
        db.put_message(user_msg)
    except Exception:
        logger.exception("put_user_failed", extra={"session_id": session_id})
        yield _err("internal", "request failed")
        return

    # --- Step 3: Load context. -----------------------------------------------
    try:
        context = db.query_messages(session_id, limit=20)
    except Exception:
        logger.exception("load_context_failed", extra={"session_id": session_id})
        context = []

    # --- Step 4: Drive the adapter. ------------------------------------------
    assistant_message_id = str(uuid.uuid4())
    buffer = ""
    tokens_in = 0
    tokens_out = 0
    truncated = False
    error_emitted = False
    first_delta_emitted = False
    tool_start_count = 0
    stream_start_ms = time.monotonic() * 1000.0
    # Track open tool calls so we can time each one individually (R8.2 —
    # tool_call_start / tool_call_end with duration_ms).
    tool_timers: dict[str, float] = {}

    try:
        stream = agent_mod.stream_response(context, user_message)
        async for event in stream:
            etype = event.get("type")
            if etype == "text_delta":
                text = str(event.get("text", ""))
                if not text:
                    continue
                if not first_delta_emitted:
                    first_delta_emitted = True
                    metrics_mod.record_first_token_latency_ms(
                        time.monotonic() * 1000.0 - stream_start_ms,
                    )
                prev_len = len(buffer)
                buffer = buffer + text
                # Loop invariant: buffer only grows.
                assert len(buffer) >= prev_len, "buffer monotonicity violated"
                tokens_out += int(event.get("tokens", 0) or 0)
                yield _delta(text)
            elif etype == "tool_use_start":
                tool_start_count += 1
                name = str(event.get("name", ""))
                args = cast(dict[str, Any], event.get("args") or {})
                args_hash = _hash_args(args)
                tool_timers[name] = time.monotonic() * 1000.0
                logger.info(
                    "tool_call_start",
                    extra={
                        "event": "tool_call_start",
                        "tool_name": name,
                        "args_hash": args_hash,
                    },
                )
                yield _tool_call(name, args)
            elif etype == "tool_use_result":
                name = str(event.get("name", ""))
                result = event.get("result")
                duration_ms = 0.0
                if name in tool_timers:
                    duration_ms = time.monotonic() * 1000.0 - tool_timers.pop(name)
                logger.info(
                    "tool_call_end",
                    extra={
                        "event": "tool_call_end",
                        "tool_name": name,
                        "result_size_bytes": _result_size_bytes(result),
                        "duration_ms": round(duration_ms, 2),
                        "status": "ok",
                    },
                )
                yield _tool_result(name, result)
            elif etype == "usage":
                tokens_in = int(event.get("input_tokens", 0) or 0)
            elif etype == "stop":
                break
            else:
                # Ignore unknown event types; adapters may add new ones.
                continue
    except Exception as exc:
        # Classify the failure so clients can react sensibly. We catch
        # anything that looks like a Bedrock throttle and surface it as
        # `throttled`; anything else is `internal`. Don't leak the message.
        truncated = True
        error_emitted = True
        exc_name = type(exc).__name__.lower()
        if "throttl" in exc_name or "toomany" in exc_name:
            metrics_mod.record_bedrock_throttle()
            logger.warning(
                "bedrock_throttled",
                extra={"session_id": session_id, "exc": type(exc).__name__},
            )
            yield _err("throttled", "upstream is throttling; please retry shortly")
        else:
            logger.exception("stream_failed", extra={"session_id": session_id})
            yield _err("internal", "request failed")

    # --- Step 5: Persist assistant message (even on partial). ---------------
    await _persist_assistant(
        session_id=session_id,
        message_id=assistant_message_id,
        buffer=buffer,
        tokens_in=tokens_in,
        tokens_out=tokens_out,
        truncated=truncated,
    )

    # Emit per-turn metrics (R8.3). `tokens_in` and `tokens_out` can both be
    # 0 on a pure-error path (nothing streamed); still useful to record
    # `tool_calls_per_turn = 0` so the series is continuous.
    metrics_mod.record_tokens(tokens_in, tokens_out)
    metrics_mod.record_tool_calls_per_turn(tool_start_count)

    # --- Step 6: Terminal done — only on clean completion. -------------------
    if not error_emitted:
        yield _done(assistant_message_id, tokens_in, tokens_out)


__all__ = ["stream_agent_response"]
