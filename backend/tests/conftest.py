"""Shared pytest configuration for the backend test suite.

Adds the repo root to `sys.path` so `from shared.types.python.sse import …`
resolves — `shared/` is a sibling of `backend/`, not a sub-package, and we
can't use editable installs across the whole monorepo without introducing
a pyproject there.
"""

from __future__ import annotations

import sys
from pathlib import Path

# backend/tests/conftest.py → parents[2] is the repo root (agentic-streaming-pattern/).
_REPO_ROOT = Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))
