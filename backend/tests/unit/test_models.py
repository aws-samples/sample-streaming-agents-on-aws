"""Smoke tests for the dataclasses in app.models."""

from __future__ import annotations

from app.models import Message, MessagePersistResult, Session, ToolCall


def test_tool_call_defaults() -> None:
    tc = ToolCall(name="get_patient")
    assert tc.name == "get_patient"
    assert tc.args == {}
    assert tc.result_ref == ""


def test_message_construction() -> None:
    msg = Message(
        session_id="s1",
        created_at="2024-01-01T00:00:00.000Z",
        message_id="m1",
        role="user",
        content="hi",
    )
    assert msg.role == "user"
    assert msg.tool_calls == ()
    assert msg.tokens_in == 0


def test_session_construction() -> None:
    s = Session(
        session_id="s1",
        user_id="u1",
        use_case="demo",
        created_at="2024-01-01T00:00:00.000Z",
    )
    assert s.metadata == {}


def test_message_is_frozen() -> None:
    msg = Message(
        session_id="s1",
        created_at="2024-01-01T00:00:00.000Z",
        message_id="m1",
        role="user",
        content="hi",
    )
    import dataclasses  # noqa: PLC0415 — only needed in this one assertion

    try:
        msg.content = "hacked"  # type: ignore[misc]
    except dataclasses.FrozenInstanceError:
        return
    raise AssertionError("Message should be frozen")


def test_persist_result_values() -> None:
    assert MessagePersistResult(status="written").status == "written"
    assert MessagePersistResult(status="duplicate").status == "duplicate"
