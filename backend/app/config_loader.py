"""Startup config loader — imports the prompt + tools modules eagerly.

Called from `main.py`'s startup hook so misconfig surfaces as a hard startup
failure instead of a mysterious first-request 500 (Design R2.1, R2.2).

The tool inventory is logged at INFO so operators can audit what the agent
will be able to do in this deploy — useful for reviewers diffing prompt +
tools changes across versions.
"""

from __future__ import annotations

import inspect
import logging
from typing import Any

from . import agent as agent_mod

logger = logging.getLogger(__name__)


def _tool_display_name(tool: Any) -> str:
    # Strands' DecoratedFunctionTool exposes `tool_spec["name"]`; our local
    # fallback decorator doesn't. Fall back to `__name__`.
    spec = getattr(tool, "tool_spec", None)
    if isinstance(spec, dict) and isinstance(spec.get("name"), str):
        return str(spec["name"])
    name = getattr(tool, "_tool_name", None)
    if isinstance(name, str):
        return name
    return getattr(tool, "__name__", "<unnamed>")


def _tool_doc(tool: Any) -> str:
    doc = inspect.getdoc(tool) or ""
    first_line = doc.splitlines()[0].strip() if doc else ""
    return first_line[:120]


def load_all() -> dict[str, Any]:
    """Validate and cache both the system prompt and the tool registry.

    Returns a small summary dict for logging. Raises on any failure.
    """
    prompt = agent_mod.load_system_prompt()
    tools = agent_mod.load_tools()

    inventory = [{"name": _tool_display_name(t), "doc": _tool_doc(t)} for t in tools]
    logger.info(
        "agent_config_loaded",
        extra={
            "prompt_len": len(prompt),
            "tool_count": len(tools),
            "tools": inventory,
        },
    )
    return {
        "prompt_len": len(prompt),
        "tool_count": len(tools),
        "tools": inventory,
    }


__all__ = ["load_all"]
