# shared/

Single source of truth for the HTTP contract between the Next.js BFF (frontend)
and the FastAPI + Strands agent service (backend), plus the Server-Sent Events
envelope the browser consumes.

## Files

- `openapi.yaml` — OpenAPI 3.1 document describing `POST /invoke-streaming/{session_id}`,
  `GET /healthz`, the `SseEvent` discriminated union, and the `X-Service-Token`
  - `X-Principal` auth schemes.
- `types/typescript/` — hand-written TypeScript types mirroring the OpenAPI
  schemas. Import via the barrel file `types/typescript/index.ts`.
- `types/python/` — hand-written Pydantic v2 models mirroring the same schemas.
- `scripts/regenerate-types.sh` — validates `openapi.yaml` with Redocly. In v1
  the type files are hand-maintained; generator tooling is deferred (see
  `docs/CUSTOMIZATION.md` open items).

## Usage

TypeScript (frontend):

```ts
import type {
  SseEvent,
  Principal,
  StreamRequest,
} from "../../shared/types/typescript";
```

Python (backend): Phase 4 vendors these modules into `backend/app/` rather
than importing across the monorepo boundary, because the backend container
image builds from `backend/` alone and vendoring avoids a packaging /
tree-shaking decision at build time. Locally you can still import them:

```py
from shared.types.python.sse import SseEvent, Principal, StreamRequest
```

with `PYTHONPATH` rooted at `agentic-streaming-pattern/`.

## Regeneration

After editing `openapi.yaml`:

```bash
./scripts/regenerate-types.sh
```

This validates the document with `@redocly/cli lint` (downloaded via `npx` on
first run). In v1 the type files under `types/typescript/` and `types/python/`
are hand-maintained — update them in the same commit as any `openapi.yaml`
change.

## Design references

- [`design.md` §3.2 — Frontend BFF ↔ Agent interface](../.kiro/specs/agentic-streaming-pattern/design.md)
- [`design.md` §3.3 — Agent public surface](../.kiro/specs/agentic-streaming-pattern/design.md)
- [`design.md` §6.2 — Principal + Service-token types](../.kiro/specs/agentic-streaming-pattern/design.md)
- [`design.md` §6.3 — SSE event envelope](../.kiro/specs/agentic-streaming-pattern/design.md)
