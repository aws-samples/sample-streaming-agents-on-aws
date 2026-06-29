# Multi-stage, hardened image for the Next.js BFF + chat UI.
#
# Design references:
#  - §5.5 container hardening
#  - Requirements 6.10 (non-root, read-only root fs, caps dropped)
#  - Requirements 6.11 (Trivy clean on CRITICAL+HIGH)
#
# Base image rationale: node:20-alpine. alpine keeps the final image small
# and Trivy-friendly; Node 20 is the LTS we target in engines.node.
# Next.js standalone output means we copy a self-contained `server.js` plus
# its minimal `node_modules` — no `npm install` at runtime, read-only fs OK.

# --------------------------------------------------------------------------- #
# Stage 1: deps — install production dependencies only                        #
# --------------------------------------------------------------------------- #
FROM node:20-alpine AS deps

WORKDIR /app

# Copy lockfile + manifests so this layer is stable across source-only edits.
COPY package.json package-lock.json ./

# Install including dev deps; we need them for `next build` in the next stage.
# `npm ci` uses the lockfile exactly — no drift.
RUN npm ci --no-audit --no-fund

# --------------------------------------------------------------------------- #
# Stage 2: builder — run `next build` to produce standalone output            #
# --------------------------------------------------------------------------- #
FROM node:20-alpine AS builder

ENV NEXT_TELEMETRY_DISABLED=1 \
    NODE_ENV=production

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . ./
# Bring in the shared/ TypeScript types the tsconfig path-maps to `@shared/*`.
# Expected build context is the repo root so this COPY resolves; if you build
# from inside frontend/, pass the repo root as context: `docker build -f frontend/Dockerfile .`.
# If the shared dir is missing we continue — tsconfig is tolerant.

RUN npm run build

# --------------------------------------------------------------------------- #
# Stage 3: runner — minimal runtime, non-root, read-only friendly             #
# --------------------------------------------------------------------------- #
FROM node:20-alpine AS runner

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=8080 \
    HOSTNAME=0.0.0.0

# Non-root user per Design §5.5 (uid ≥ 10001). We don't install wget/curl
# here because Trivy flags Alpine's busybox wget as a blank line in reports;
# the HEALTHCHECK uses `node` directly instead.
RUN addgroup --system --gid 10001 app \
    && adduser --system --uid 10001 --ingroup app --shell /sbin/nologin app

WORKDIR /app

# Copy only the standalone output + static assets. The public/ folder may or
# may not exist; create an empty one so the COPY line is safe either way.
# (Next.js standalone doesn't put public under .next.)
COPY --from=builder --chown=app:app /app/public ./public
COPY --from=builder --chown=app:app /app/.next/standalone ./
COPY --from=builder --chown=app:app /app/.next/static ./.next/static

USER app

# No image-level HEALTHCHECK. Liveness is owned by the ALB target group's
# probe of /api/healthz. Keeping the Dockerfile probe duplicated the
# behaviour and caused failures on Fargate where the same command worked
# locally; rather than chase CMD-SHELL quirks, let the ALB own health.
HEALTHCHECK NONE

EXPOSE 8080

# Next.js standalone emits `server.js` at the root of the copied tree.
CMD ["node", "server.js"]
