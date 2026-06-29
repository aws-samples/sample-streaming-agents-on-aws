"""Strands wiring — system prompt + tool loading + streaming adapter.

The Strands SDK surface for `Agent.stream_async` is evolving (1.x minor
versions change shapes between releases), so this module goes through an
`AgentStream` Protocol so the rest of the service can be exercised against
a deterministic `MockAdapter` in tests. The real Strands call is boxed in
`_StrandsAdapter` and carries a `# TODO(phase-7)` marker: Phase 7 is where
we wire the final BEDROCK_MODEL_ARN + task-role path, so touching the real
SDK call is deliberately deferred out of unit tests.

The public entry point is `stream_response(context, user_message)` which
returns an async iterator of the normalized dict shapes documented inline.
"""

from __future__ import annotations

import importlib
import os
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any, Protocol

from .models import Message

_MAX_TOOL_CALLS_PER_TURN = 12
_SYSTEM_PROMPT_PATH_DEFAULT = (
    Path(__file__).resolve().parent.parent / "config" / "prompts" / "system.md"
)
_TOOLS_MODULE_NAME = "config.tools"
_BEDROCK_ARN_ENV = "BEDROCK_MODEL_ARN"


# --------------------------------------------------------------------------- #
# System prompt                                                               #
# --------------------------------------------------------------------------- #

_system_prompt_cache: str | None = None


def load_system_prompt(path: Path | None = None) -> str:
    """Read the system prompt from disk. Cached after first read — the file
    is bundled into the container image, so re-reading is wasteful, and the
    cache lets tests swap the `path` override only on the first call.

    Fails loudly on missing / empty file. Design R2.1 requires that
    misconfig fails fast at startup rather than producing a silently-broken
    agent with an empty persona.
    """
    global _system_prompt_cache  # noqa: PLW0603 — module-level memoization is deliberate
    if _system_prompt_cache is not None and path is None:
        return _system_prompt_cache

    target = path or _SYSTEM_PROMPT_PATH_DEFAULT
    if not target.is_file():
        raise RuntimeError(f"system prompt not found at {target!s}")
    text = target.read_text(encoding="utf-8").strip()
    if not text:
        raise RuntimeError(f"system prompt at {target!s} is empty")

    if path is None:
        _system_prompt_cache = text
    return text


# --------------------------------------------------------------------------- #
# Tool loading                                                                #
# --------------------------------------------------------------------------- #

_tools_cache: list[Callable[..., Any]] | None = None


def _is_tool(obj: Any) -> bool:
    """Heuristic: is this attribute a Strands @tool-decorated function?

    The Strands @tool decorator returns a `DecoratedFunctionTool` instance,
    which carries `tool_spec` (property) + `_tool_name`. For resilience to
    future Strands refactors and to support our local fallback decorator
    (`@tool` that just sets `_is_tool = True`), we accept either marker.
    """
    if obj is None:
        return False
    if getattr(obj, "_is_tool", False):
        return True
    if hasattr(obj, "tool_spec") and hasattr(obj, "_tool_name"):
        return True
    return hasattr(obj, "_strands_tool_metadata")


def load_tools(module_name: str | None = None) -> list[Callable[..., Any]]:
    """Import the user's tools module and return every @tool-decorated
    attribute. Memoized — the module load is idempotent and customers
    cannot hot-swap tools without a restart.
    """
    global _tools_cache  # noqa: PLW0603 — module-level memoization is deliberate
    if _tools_cache is not None and module_name is None:
        return list(_tools_cache)

    target = module_name or _TOOLS_MODULE_NAME
    try:
        mod = importlib.import_module(target)
    except ImportError as exc:
        raise RuntimeError(
            f"could not import tools module {target!r}: {exc}. "
            "Ensure `backend/config/tools.py` exists and is importable; "
            "customers edit this file to retarget the domain.",
        ) from exc

    tools: list[Callable[..., Any]] = []
    for name in dir(mod):
        if name.startswith("_"):
            continue
        obj = getattr(mod, name)
        if _is_tool(obj):
            tools.append(obj)

    if module_name is None:
        _tools_cache = list(tools)
    return tools


# --------------------------------------------------------------------------- #
# Adapter Protocol — stable contract the rest of the service binds to        #
# --------------------------------------------------------------------------- #


class AgentStream(Protocol):
    """Adapter surface for the Strands streaming call.

    Yields normalized dicts shaped like:

        {"type": "text_delta", "text": str, "tokens": int}
        {"type": "tool_use_start", "name": str, "args": dict}
        {"type": "tool_use_result", "name": str, "result": Any}
        {"type": "usage", "input_tokens": int}
        {"type": "stop"}

    `tokens` on `text_delta` is a best-effort per-delta token count; it may
    be 0 if the underlying SDK doesn't expose it, in which case callers
    should rely on the final `usage` event for total output tokens.
    """

    def __call__(
        self,
        *,
        system_prompt: str,
        tools: list[Callable[..., Any]],
        context: list[Message],
        user_message: str,
        model_arn: str,
    ) -> AsyncIterator[dict[str, Any]]: ...


# --------------------------------------------------------------------------- #
# Real Strands adapter — TODO(phase-7): wire to Bedrock-backed Agent          #
# --------------------------------------------------------------------------- #


class _StrandsAdapter:
    """Real adapter against `strands.Agent` using the Bedrock model.

    Uses `Agent.stream_async(user_message)` which yields events. The Strands
    1.x `stream_async` yields dicts with a `"data"` key for text chunks. We
    normalize these into the `AgentStream` protocol shapes so the rest of the
    service stays adapter-agnostic.
    """

    async def __call__(
        self,
        *,
        system_prompt: str,
        tools: list[Callable[..., Any]],
        context: list[Message],
        user_message: str,
        model_arn: str,
    ) -> AsyncIterator[dict[str, Any]]:
        from strands import Agent
        from strands.models import BedrockModel
        from botocore.config import Config as BotoConfig

        # Build the Bedrock model using the ARN from the task role environment.
        # The task role is scoped to invoke only Claude models, so this is safe.
        model = BedrockModel(
            model_id=model_arn,
            boto_client_config=BotoConfig(
                read_timeout=300,
                connect_timeout=180,
                retries={"max_attempts": 3, "mode": "adaptive"},
            ),
            streaming=True,
        )

        # Build conversation history from context messages for the agent.
        messages: list[dict[str, Any]] = []
        for msg in context:
            if msg.role == "user":
                messages.append({"role": "user", "content": [{"text": msg.content}]})
            elif msg.role == "assistant" and msg.content:
                messages.append({"role": "assistant", "content": [{"text": msg.content}]})

        # Create the agent with context
        agent = Agent(
            model=model,
            system_prompt=system_prompt,
            tools=tools,
            messages=messages if messages else None,
        )

        # Stream the response using stream_async — the same pattern ENTenna uses.
        input_tokens = 0
        # Track which tool_use_id we've already emitted a start for, so we
        # don't flood the budget with the incremental streaming events.
        _seen_tool_ids: set[str] = set()
        async for item in agent.stream_async(user_message):
            if "data" in item:
                text = str(item["data"])
                if text:
                    yield {"type": "text_delta", "text": text, "tokens": 0}
            elif "usage" in item:
                usage = item["usage"]
                input_tokens = usage.get("input_tokens", 0)
                yield {
                    "type": "usage",
                    "input_tokens": input_tokens,
                }
            elif "current_tool_use" in item:
                tool_info = item["current_tool_use"]
                name = tool_info.get("name", "")
                tool_use_id = tool_info.get("toolUseId", "") or tool_info.get("id", "") or name
                # Only emit tool_use_start ONCE per unique tool invocation.
                # Strands streams many `current_tool_use` events per call as
                # the input JSON is generated incrementally.
                if name and tool_use_id not in _seen_tool_ids:
                    _seen_tool_ids.add(tool_use_id)
                    args_raw = tool_info.get("input", {})
                    if isinstance(args_raw, str):
                        try:
                            import json as _json
                            args = _json.loads(args_raw) if args_raw.strip() else {}
                        except (ValueError, TypeError):
                            args = {}
                    elif isinstance(args_raw, dict):
                        args = args_raw
                    else:
                        args = {}
                    yield {"type": "tool_use_start", "name": name, "args": args}
            elif "tool_result" in item:
                result = item["tool_result"]
                name = result.get("name", "")
                output = result.get("content", "")
                yield {"type": "tool_use_result", "name": name, "result": output}

        yield {"type": "stop"}


_adapter: AgentStream = _StrandsAdapter()


def get_adapter() -> AgentStream:
    return _adapter


def set_adapter(adapter: AgentStream) -> None:
    """Tests and future phase-7 code override the adapter here."""
    global _adapter  # noqa: PLW0603 — module-level adapter singleton
    _adapter = adapter


# --------------------------------------------------------------------------- #
# Public entry point                                                          #
# --------------------------------------------------------------------------- #


async def stream_response(
    context: list[Message],
    user_message: str,
) -> AsyncIterator[dict[str, Any]]:
    """Thin wrapper that:

    * pulls system prompt + tools (memoized)
    * reads `BEDROCK_MODEL_ARN` from env (Design §5.1 — task role scopes this)
    * enforces MAX_TOOL_CALLS_PER_TURN by counting `tool_use_start` events

    The adapter itself owns the retry / backoff / Bedrock throttle handling;
    this function is pure orchestration.
    """
    model_arn = os.getenv(_BEDROCK_ARN_ENV)
    if not model_arn:
        raise RuntimeError(
            f"{_BEDROCK_ARN_ENV} is not set; the task role scopes InvokeModel to "
            "a specific model ARN and this env var tells the agent which.",
        )

    system_prompt = load_system_prompt()
    tools = load_tools()
    adapter = get_adapter()

    tool_start_count = 0
    async for event in adapter(
        system_prompt=system_prompt,
        tools=tools,
        context=context,
        user_message=user_message,
        model_arn=model_arn,
    ):
        if not isinstance(event, dict) or "type" not in event:
            # Defensive: adapters must yield the documented shape.
            continue
        if event["type"] == "tool_use_start":
            tool_start_count += 1
            if tool_start_count > _MAX_TOOL_CALLS_PER_TURN:
                # Short-circuit. Callers see a stop; streaming engine will
                # persist the partial assistant message.
                yield {"type": "stop"}
                return
        yield event


def _reset_caches_for_tests() -> None:
    """Clear memoized prompt + tools. Tests only."""
    global _system_prompt_cache, _tools_cache  # noqa: PLW0603 — test-only reset
    _system_prompt_cache = None
    _tools_cache = None


__all__ = [
    "AgentStream",
    "get_adapter",
    "load_system_prompt",
    "load_tools",
    "set_adapter",
    "stream_response",
]
