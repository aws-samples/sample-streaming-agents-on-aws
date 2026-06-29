# shared/types/python/sse.py
"""Shared SSE + API types for the Agentic Streaming Pattern.

Generated from ../../openapi.yaml. Hand-written in Phase 0; Phase 4/5 may
regenerate via shared/scripts/regenerate-types.sh. If you edit this file
without updating openapi.yaml, you are Doing It Wrong.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field


class Principal(BaseModel):
    sub: str
    email: str
    roles: list[str]
    iat: int
    exp: int


class StreamRequest(BaseModel):
    message: Annotated[str, Field(min_length=1, max_length=16_384)]
    context_hints: dict[str, Any] | None = None


class ToolCall(BaseModel):
    name: str
    args_hash: str
    result_ref: str


class _DeltaData(BaseModel):
    text: str


class DeltaEvent(BaseModel):
    event: Literal["delta"] = "delta"
    data: _DeltaData


class _ToolCallData(BaseModel):
    name: str
    args: dict[str, Any]


class ToolCallEvent(BaseModel):
    event: Literal["tool_call"] = "tool_call"
    data: _ToolCallData


class _ToolResultData(BaseModel):
    name: str
    result_summary: str


class ToolResultEvent(BaseModel):
    event: Literal["tool_result"] = "tool_result"
    data: _ToolResultData


ErrorEventCode = Literal[
    "throttled",
    "tool_failed",
    "internal",
    "forbidden",
    "bad_request",
    "temporary",
]


class _ErrorData(BaseModel):
    code: ErrorEventCode
    message: str


class ErrorEvent(BaseModel):
    event: Literal["error"] = "error"
    data: _ErrorData


class _DoneData(BaseModel):
    message_id: str
    tokens_in: Annotated[int, Field(ge=0)]
    tokens_out: Annotated[int, Field(ge=0)]


class DoneEvent(BaseModel):
    event: Literal["done"] = "done"
    data: _DoneData


SseEvent = DeltaEvent | ToolCallEvent | ToolResultEvent | ErrorEvent | DoneEvent


class HealthStatus(BaseModel):
    status: Literal["ok", "degraded"]
    version: str


class _ErrorEnvelopeBody(BaseModel):
    code: str
    message: str
    request_id: str | None = None


class ErrorEnvelope(BaseModel):
    error: _ErrorEnvelopeBody


__all__ = [
    "Principal",
    "StreamRequest",
    "ToolCall",
    "DeltaEvent",
    "ToolCallEvent",
    "ToolResultEvent",
    "ErrorEventCode",
    "ErrorEvent",
    "DoneEvent",
    "SseEvent",
    "HealthStatus",
    "ErrorEnvelope",
]
