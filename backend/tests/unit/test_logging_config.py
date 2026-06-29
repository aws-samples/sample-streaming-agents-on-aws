"""Unit tests for structured logging configuration + context propagation."""

from __future__ import annotations

import io
import json
import logging

import pytest

from app.logging_config import (
    configure_logging,
    get_req_id,
    get_session_id,
    with_request_context,
)


def _drain_json_lines(buf: io.StringIO) -> list[dict[str, object]]:
    """Parse each newline-delimited JSON log line from `buf`."""
    buf.seek(0)
    out: list[dict[str, object]] = []
    for line in buf.read().splitlines():
        if not line.strip():
            continue
        out.append(json.loads(line))
    return out


@pytest.fixture
def json_log_buffer() -> io.StringIO:
    """Configure logging then swap the handler's stream to an in-memory
    buffer so we can assert on emitted JSON. Yields the buffer."""
    configure_logging()
    root = logging.getLogger()
    assert root.handlers, "configure_logging must install at least one handler"
    handler = root.handlers[0]
    assert isinstance(handler, logging.StreamHandler)

    buf = io.StringIO()
    original_stream = handler.stream
    handler.setStream(buf)
    try:
        yield buf
    finally:
        handler.setStream(original_stream)


def test_emits_json_with_ts_level_event(json_log_buffer: io.StringIO) -> None:
    logger = logging.getLogger("asp.test.structured")
    logger.info("something_happened", extra={"extra_field": 42})
    lines = _drain_json_lines(json_log_buffer)
    assert lines, "expected at least one log line"
    record = lines[-1]
    assert "ts" in record
    assert record["level"] == "info"
    # stdlib logging's `msg` becomes the structlog "event" field via
    # ProcessorFormatter.
    assert record.get("event") == "something_happened"
    assert record.get("extra_field") == 42


def test_context_vars_flow_into_log_line(json_log_buffer: io.StringIO) -> None:
    logger = logging.getLogger("asp.test.ctx")
    with with_request_context("req-123", "sess-456"):
        assert get_req_id() == "req-123"
        assert get_session_id() == "sess-456"
        logger.info("inside")
    # Outside the with-block, contextvars are restored to None.
    assert get_req_id() is None
    assert get_session_id() is None

    lines = _drain_json_lines(json_log_buffer)
    matching = [line for line in lines if line.get("event") == "inside"]
    assert matching, f"expected an 'inside' log line in {lines!r}"
    line = matching[-1]
    assert line.get("req_id") == "req-123"
    assert line.get("session_id") == "sess-456"


def test_nested_context_binds_shadow_and_restore(json_log_buffer: io.StringIO) -> None:
    logger = logging.getLogger("asp.test.nested")
    with with_request_context("outer", "outer-sess"):
        logger.info("outer_scope")
        with with_request_context("inner"):
            logger.info("inner_scope")
        logger.info("after_inner")

    lines = _drain_json_lines(json_log_buffer)
    events = {line.get("event"): line for line in lines if "event" in line}
    assert events["outer_scope"].get("req_id") == "outer"
    assert events["outer_scope"].get("session_id") == "outer-sess"
    # Inner scope overrides req_id but session_id is still the outer one (we
    # don't overwrite with a None inner value).
    assert events["inner_scope"].get("req_id") == "inner"
    assert events["inner_scope"].get("session_id") == "outer-sess"
    # After exiting the inner, outer req_id is restored.
    assert events["after_inner"].get("req_id") == "outer"
