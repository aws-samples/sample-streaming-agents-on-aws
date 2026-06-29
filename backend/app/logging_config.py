"""Structured logging configuration (Design §9.3, R8.2).

One-call setup: `configure_logging()` routes stdlib `logging` through
`structlog` so every log line is a single JSON object with:

    {"ts": "...", "level": "...", "req_id": "...", "session_id": "...",
     "event": "...", ...event-specific...}

`req_id` and `session_id` are propagated via `contextvars`, so any log call
inside a `with_request_context(...)` scope automatically carries them
without plumbing extra args through every function signature.

We deliberately keep this thin — no third-party log-shippers, no filters,
no rotation. stdout → CloudWatch Logs via the ECS awslogs driver does the
rest.
"""

from __future__ import annotations

import logging
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any

import structlog

_req_id_var: ContextVar[str | None] = ContextVar("asp_req_id", default=None)
_session_id_var: ContextVar[str | None] = ContextVar("asp_session_id", default=None)

_configured = False


def _inject_context_vars(
    _logger: Any,
    _method_name: str,
    event_dict: dict[str, Any],
) -> dict[str, Any]:
    """structlog processor — copy the current req_id / session_id into the
    event dict if they're not already set by the caller.
    """
    req_id = _req_id_var.get()
    if req_id is not None and "req_id" not in event_dict:
        event_dict["req_id"] = req_id
    session_id = _session_id_var.get()
    if session_id is not None and "session_id" not in event_dict:
        event_dict["session_id"] = session_id
    return event_dict


def configure_logging(level: int = logging.INFO) -> None:
    """Install the structlog JSON renderer on the root stdlib logger.

    Idempotent — repeated calls (tests, reload-driven reinit) are cheap.
    """
    global _configured  # noqa: PLW0603 — module-level init flag
    if _configured:
        return

    timestamper = structlog.processors.TimeStamper(fmt="iso", utc=True, key="ts")

    shared_processors: list[Any] = [
        structlog.contextvars.merge_contextvars,
        # ExtraAdder surfaces any `extra={...}` fields from stdlib logging
        # records into the structlog event dict so foreign (stdlib) logs get
        # the same structured fields as native structlog calls.
        structlog.stdlib.ExtraAdder(),
        _inject_context_vars,
        structlog.processors.add_log_level,
        timestamper,
        structlog.processors.StackInfoRenderer(),
        structlog.processors.format_exc_info,
    ]

    # Route stdlib logging records into structlog so `logging.getLogger(...)`
    # emits the same JSON shape as direct `structlog.get_logger()` calls.
    formatter = structlog.stdlib.ProcessorFormatter(
        foreign_pre_chain=shared_processors,
        processors=[
            structlog.stdlib.ProcessorFormatter.remove_processors_meta,
            structlog.processors.JSONRenderer(),
        ],
    )

    handler = logging.StreamHandler(stream=sys.stdout)
    handler.setFormatter(formatter)

    root = logging.getLogger()
    # Remove anything uvicorn or pytest installed before us — we want one
    # authoritative JSON sink.
    for h in list(root.handlers):
        root.removeHandler(h)
    root.addHandler(handler)
    root.setLevel(level)

    structlog.configure(
        processors=[
            *shared_processors,
            structlog.stdlib.ProcessorFormatter.wrap_for_formatter,
        ],
        wrapper_class=structlog.stdlib.BoundLogger,
        logger_factory=structlog.stdlib.LoggerFactory(),
        cache_logger_on_first_use=True,
    )

    _configured = True


@contextmanager
def with_request_context(
    req_id: str | None,
    session_id: str | None = None,
) -> Iterator[None]:
    """Bind `req_id` + optional `session_id` into the contextvars for the
    duration of the with-block. Nested binds shadow the outer values and
    restore them on exit. `None` values are skipped — don't overwrite an
    outer bind with nothing.
    """
    tokens: list[Any] = []
    if req_id is not None:
        tokens.append(_req_id_var.set(req_id))
    if session_id is not None:
        tokens.append(_session_id_var.set(session_id))
    try:
        yield
    finally:
        for token in reversed(tokens):
            # ContextVar.reset restores the prior value exactly.
            if token is not None:
                try:
                    if token.var is _req_id_var:
                        _req_id_var.reset(token)
                    elif token.var is _session_id_var:
                        _session_id_var.reset(token)
                except (LookupError, ValueError):  # pragma: no cover — defensive
                    pass


def get_req_id() -> str | None:
    """Read the current request id (test + introspection helper)."""
    return _req_id_var.get()


def get_session_id() -> str | None:
    """Read the current session id (test + introspection helper)."""
    return _session_id_var.get()


__all__ = [
    "configure_logging",
    "get_req_id",
    "get_session_id",
    "with_request_context",
]
