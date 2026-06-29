#!/usr/bin/env bash
# Install pre-commit hooks for the Agentic Streaming Pattern.
#
# Usage: scripts/install-hooks.sh
#
# Does three things:
#   1. Installs the pre-commit framework if it's not on PATH (user-level pip install)
#   2. Installs the git hook into .git/hooks/pre-commit
#   3. Runs the hooks once against all tracked files, surfacing any existing issues

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${HERE}/.." && pwd)"

cd "${REPO_ROOT}"

if ! command -v pre-commit >/dev/null 2>&1; then
  echo "==> pre-commit not found; installing (pip install --user pre-commit)"
  python3 -m pip install --user pre-commit
  # Best-effort: add the user-bin to PATH for the rest of the script
  USER_BIN="$(python3 -m site --user-base)/bin"
  export PATH="${USER_BIN}:${PATH}"
fi

# If the repo root isn't a git repo (e.g. agentic-streaming-pattern is a subfolder of
# a larger workspace), walk up until we find one.
if [ ! -d "${REPO_ROOT}/.git" ]; then
  echo "==> ${REPO_ROOT} is not a git repo root; searching upward"
  CANDIDATE="${REPO_ROOT}"
  while [ "${CANDIDATE}" != "/" ] && [ ! -d "${CANDIDATE}/.git" ]; do
    CANDIDATE="$(cd "${CANDIDATE}/.." && pwd)"
  done
  if [ -d "${CANDIDATE}/.git" ]; then
    echo "==> Found git repo at ${CANDIDATE}"
    # Install using the repo-root config but hook into the actual .git
    cd "${CANDIDATE}"
    pre-commit install --config "${REPO_ROOT}/.pre-commit-config.yaml"
    echo "==> Running pre-commit on all tracked files (first run may take ~1m)"
    pre-commit run --config "${REPO_ROOT}/.pre-commit-config.yaml" --all-files || {
      echo "!! pre-commit found issues. Review the output above."
      echo "!! Most auto-fix themselves on re-run. Re-run this script or commit to retry."
      exit 1
    }
  else
    echo "!! No git repo found at or above ${REPO_ROOT}."
    echo "!! Run 'git init' first, then re-run this script."
    exit 1
  fi
else
  pre-commit install
  echo "==> Running pre-commit on all tracked files (first run may take ~1m)"
  pre-commit run --all-files || {
    echo "!! pre-commit found issues. Review the output above."
    echo "!! Most auto-fix themselves on re-run. Re-run this script or commit to retry."
    exit 1
  }
fi

echo "==> Pre-commit installed. Every 'git commit' now runs the hooks."
echo "==> Bypass in emergencies with 'git commit --no-verify' (discouraged)."
