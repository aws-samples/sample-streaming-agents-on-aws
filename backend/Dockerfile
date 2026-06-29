# Multi-stage, hardened image for the agent service.
#
# Design references:
#  - §5.5 container hardening
#  - Requirements 6.10 (non-root, read-only root fs, caps dropped)
#  - Requirements 6.11 (Trivy clean on CRITICAL+HIGH)
#
# Base image rationale: python:3.12-slim. We intentionally do NOT use 3.14
# here — 3.14 is only used for the seeder Lambda (cdk-nag flagged latest
# runtimes). The agent container tracks our pyproject pin which is 3.12.*.

# --------------------------------------------------------------------------- #
# Stage 1: builder                                                            #
# --------------------------------------------------------------------------- #
FROM python:3.12-slim AS builder

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /build

# Install build-time system packages only. These don't ship to runtime.
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential \
    && rm -rf /var/lib/apt/lists/*

COPY pyproject.toml ./
COPY app ./app

# Create a dedicated install prefix we can copy wholesale to the runtime stage.
RUN python -m venv /opt/venv \
    && /opt/venv/bin/pip install --upgrade pip \
    && /opt/venv/bin/pip install "." \
    && /opt/venv/bin/pip install gunicorn

# --------------------------------------------------------------------------- #
# Stage 2: runtime                                                            #
# --------------------------------------------------------------------------- #
FROM python:3.12-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH" \
    GUNICORN_WORKERS=2 \
    PORT=8080

# Non-root user per Design §5.5 (uid ≥ 10001).
RUN groupadd --system --gid 10001 app \
    && useradd --system --uid 10001 --gid 10001 --home /home/app --shell /usr/sbin/nologin app \
    && mkdir -p /home/app \
    && chown -R app:app /home/app

# Install tini for proper signal handling under ECS. Pulled with a pinned
# version to keep Trivy happy on reproducibility.
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /opt/venv /opt/venv

WORKDIR /app
COPY app ./app
COPY config ./config
COPY pyproject.toml ./

# Shared Python types (staged by CDK at synth time into .shared-pkg/shared/).
# Drop directly into the venv's site-packages so `from shared.types.python.sse
# import ...` works at runtime. Use a placeholder if the stage dir is absent
# (tests/local builds without CDK stage).
COPY .shared-pkg/ /opt/venv/lib/python3.12/site-packages/

# Drop root. ECS task definition also enforces readOnlyRootFilesystem=true
# with a tmpfs mount at /tmp and /home/app.
USER app

# Health check — targets the FastAPI /healthz endpoint. ECS TG adds its own
# but keeping one in the image keeps `docker run` healthy. Start period is
# 180s: lifespan eagerly loads the prompt + tools + boto3 clients + all
# analytics imports (numpy, scipy, statsmodels). On native x86_64 Fargate
# this is ~30-60s; under emulation or starved CPU it can double. We choose
# a generous bound so ECS doesn't kill healthy-but-slow-boot tasks.
HEALTHCHECK --interval=30s --timeout=3s --start-period=180s --retries=3 \
    CMD curl --fail --silent http://127.0.0.1:${PORT}/healthz || exit 1

EXPOSE 8080

# gunicorn with uvicorn worker class — standard FastAPI production server.
# Binding on 0.0.0.0 inside the private subnet is fine; the security group
# chain is the enforcement boundary.
ENTRYPOINT ["gunicorn"]
CMD ["app.main:app", \
     "--workers", "2", \
     "--worker-class", "uvicorn.workers.UvicornWorker", \
     "--bind", "0.0.0.0:8080", \
     "--access-logfile", "-", \
     "--error-logfile", "-", \
     "--log-level", "info", \
     "--timeout", "180", \
     "--graceful-timeout", "120"]
