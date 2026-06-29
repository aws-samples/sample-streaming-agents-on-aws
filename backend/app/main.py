"""FastAPI app factory for the agent service.

Two HTTP endpoints:

* `GET /healthz` — liveness probe, returns `HealthStatus`.
* `POST /invoke-streaming/{session_id}` — SSE stream, one agent turn.

Plus a global exception handler that shapes any uncaught exception into a
generic `ErrorEnvelope` so we never leak internals.

Startup eagerly loads the system prompt and tool registry (Design R2.1,
R2.2) — a misconfigured deployment fails at container boot, not on the
first request.
"""

from __future__ import annotations

import logging
import os
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse
from shared.types.python.sse import (
    ErrorEnvelope,
    HealthStatus,
    Principal,
    StreamRequest,
)
from sse_starlette.sse import EventSourceResponse

from . import config_loader
from .auth import verify_service_request
from .logging_config import configure_logging, with_request_context
from .streaming import stream_agent_response

logger = logging.getLogger(__name__)

_APP_VERSION = os.getenv("APP_VERSION", "dev")
_SSE_KEEPALIVE_SECONDS = 15


async def _sse_generator(
    session_id: str,
    body: StreamRequest,
    principal: Principal,
    req_id: str,
) -> AsyncIterator[dict[str, str]]:
    """Adapt the `stream_agent_response` async iterator into the dict shape
    `sse-starlette` expects. Each SSE frame carries `event:` + `data:` (the
    JSON-encoded `SseEvent`).

    The `req_id` + `session_id` are bound into structlog contextvars for
    the duration of the stream — any log call inside `stream_agent_response`
    (including tool_call_start / _end) automatically carries them without
    extra plumbing.
    """
    with with_request_context(req_id, session_id):
        async for sse_event in stream_agent_response(session_id, body.message, principal):
            # sse-starlette sends `event:` from the "event" key and `data:`
            # from the "data" key. We serialize only the `.data` sub-model
            # (not the full SseEvent) so the wire format is:
            #   event: delta
            #   data: {"text":"hello"}
            # NOT:
            #   data: {"event":"delta","data":{"text":"hello"}}
            import json as _json
            data_payload = sse_event.data
            if hasattr(data_payload, 'model_dump'):
                data_str = _json.dumps(data_payload.model_dump())
            else:
                data_str = _json.dumps(data_payload)
            yield {
                "event": sse_event.event,
                "data": data_str,
            }


@asynccontextmanager
async def _lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """Eager-load agent config at startup — fail fast on misconfig."""
    # Install structured JSON logging before anything else emits logs.
    configure_logging()
    # Deferred imports so tests that don't exercise the full agent path can
    # still import main without a tools module on disk.
    config_loader.load_all()
    yield


def create_app() -> FastAPI:
    app = FastAPI(
        title="Agentic Streaming Pattern — Agent Service",
        version=_APP_VERSION,
        lifespan=_lifespan,
    )

    @app.get("/healthz", response_model=HealthStatus)
    async def healthz() -> HealthStatus:
        return HealthStatus(status="ok", version=_APP_VERSION)

    @app.post("/invoke-streaming/{session_id}")
    async def invoke_streaming(
        session_id: str,
        body: StreamRequest,
        request: Request,
        principal: Principal = Depends(verify_service_request),  # noqa: B008 — FastAPI dependency-injection idiom
    ) -> EventSourceResponse:
        req_id = request.headers.get("X-Request-Id") or str(uuid.uuid4())
        return EventSourceResponse(
            _sse_generator(session_id, body, principal, req_id),
            ping=_SSE_KEEPALIVE_SECONDS,
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Request-Id": req_id,
            },
        )

    @app.exception_handler(Exception)
    async def _unhandled(request: Request, exc: Exception) -> JSONResponse:
        request_id = request.headers.get("X-Request-Id") or str(uuid.uuid4())
        # exc_info=True captures the full traceback in the log sink but it
        # is NEVER returned to the caller — the envelope carries a stable
        # code and a generic message only.
        logger.exception(
            "unhandled_exception",
            extra={"request_id": request_id, "path": request.url.path},
            exc_info=exc,
        )
        envelope = ErrorEnvelope(
            error={
                "code": "internal",
                "message": "request failed",
                "request_id": request_id,
            },
        )
        return JSONResponse(status_code=500, content=envelope.model_dump())

    return app


# Module-level `app` so `gunicorn app.main:app` and `uvicorn app.main:app`
# both work without an extra factory flag.
app = create_app()


__all__ = ["app", "create_app"]
