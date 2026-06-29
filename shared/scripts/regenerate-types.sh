#!/usr/bin/env bash
set -euo pipefail

# regenerate-types.sh — regenerates shared TypeScript and Python types from openapi.yaml.
#
# v1: types are hand-maintained in shared/types/{typescript,python}/ and this
#     script only validates the OpenAPI document.
# v2: wire openapi-typescript + datamodel-code-generator (tracked in
#     `docs/CUSTOMIZATION.md` open items).

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SHARED="$(cd "${HERE}/.." && pwd)"

echo "==> Validating ${SHARED}/openapi.yaml"
if command -v npx >/dev/null 2>&1; then
  npx --yes @redocly/cli lint "${SHARED}/openapi.yaml" || {
    echo "!! openapi.yaml failed validation"
    exit 1
  }
else
  echo "!! npx not found; skipping lint (install Node 20+)"
fi

echo "==> Types are hand-maintained in v1:"
echo "    - ${SHARED}/types/typescript/sse.ts"
echo "    - ${SHARED}/types/python/sse.py"
echo "==> If you edited openapi.yaml, update both type files to match."
