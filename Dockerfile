# The ModelSure image: the engine, the CLI and the built web app in one place.
#
#   docker build -t modelsure:dev .        (or: make image)
#   docker run --rm -p 4000:4000 -e MODELSURE_ADMIN_TOKEN=change-me modelsure:dev
#
# One image runs every role; MODELSURE_MODE picks it (all, api, ingest or worker). The process
# runs as an unprivileged user, writes only under /data (MODELSURE_DATA_DIR), and works with a
# read-only root filesystem. Base images are pinned by digest; Renovate or Dependabot bumps them.
#
# This file deliberately avoids BuildKit-only syntax, so it builds with plain `docker build` and
# with `docker compose build` on machines without buildx, as well as multi-arch with buildx.

ARG PYTHON_IMAGE=python:3.13-slim@sha256:e48f59cdba69a3cbd9ed2cf0f348d90d45a8d350d98134cf1070bc106ee9ed90
ARG NODE_IMAGE=node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.13.1@sha256:4a1f3666816dafadd20ceb71eac9a7d56d7ef30279f7d64048519ab901ada336

FROM ${UV_IMAGE} AS uv

# ---- 1. The web app ------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    CI=1
WORKDIR /src
RUN corepack enable
# Manifests first, so dependencies are only fetched again when they change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY app/package.json app/
COPY sdk/js/package.json sdk/js/
RUN pnpm install --frozen-lockfile --filter app
COPY brand/ brand/
COPY scripts/ scripts/
COPY fixtures/ fixtures/
COPY app/ app/
RUN pnpm --filter app build

# ---- 2. The engine, in a virtual environment ----------------------------------------------
FROM ${PYTHON_IMAGE} AS engine
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    UV_PROJECT_ENVIRONMENT=/opt/modelsure \
    UV_NO_CACHE=1
WORKDIR /src/engine
# Locked third-party dependencies first: this layer is reused until uv.lock changes.
COPY engine/pyproject.toml engine/uv.lock engine/README.md ./
COPY LICENSE ./
RUN uv sync --frozen --no-dev --no-install-project \
      --extra postgres --extra s3 --extra gcs --extra otel
COPY engine/src/ src/
RUN uv sync --frozen --no-dev --no-editable \
      --extra postgres --extra s3 --extra gcs --extra otel
# The web app goes inside the installed package, where `modelsure serve` looks for it.
COPY --from=app /src/app/dist/ /tmp/app/
RUN site=$(/opt/modelsure/bin/python -c 'import modelsure, pathlib; print(pathlib.Path(modelsure.__file__).parent)') \
 && rm -rf "$site/api/static" \
 && cp -r /tmp/app "$site/api/static" \
 && test -f "$site/api/static/index.html"

# ---- 3. The runtime image ------------------------------------------------------------------
FROM ${PYTHON_IMAGE}

ARG VERSION=0.1.0a1
ARG REVISION=unknown
ARG CREATED=unknown
LABEL org.opencontainers.image.title="ModelSure" \
      org.opencontainers.image.description="Find out whether a cheaper or newer model is safe to switch to, tested on your own LLM traffic." \
      org.opencontainers.image.url="https://modelsure.dev" \
      org.opencontainers.image.documentation="https://github.com/modelsure/modelsure/tree/main/deploy" \
      org.opencontainers.image.source="https://github.com/modelsure/modelsure" \
      org.opencontainers.image.vendor="ModelSure" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}"

# tini runs as PID 1: it passes SIGTERM on to ModelSure, which finishes in-flight requests and
# jobs before exiting, and it reaps any stray child processes. Security updates are applied here,
# and the base image's pip is removed: ModelSure runs from its own environment and never needs it.
# tini is not pinned: Debian stable only ships security fixes to it, which we want.
# hadolint ignore=DL3008
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/* \
 && python -m pip uninstall --yes --quiet pip \
 && rm -rf /usr/local/lib/python3*/ensurepip/_bundled \
 && groupadd --system --gid 10001 modelsure \
 && useradd --system --uid 10001 --gid modelsure --home-dir /data --no-create-home \
      --shell /usr/sbin/nologin modelsure \
 && mkdir -p /data \
 && chown modelsure:modelsure /data

COPY --from=engine /opt/modelsure /opt/modelsure
COPY deploy/docker/healthcheck.py /opt/modelsure/healthcheck.py

ENV PATH=/opt/modelsure/bin:$PATH \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOME=/data \
    MODELSURE_DATA_DIR=/data \
    MODELSURE_MODE=all \
    MODELSURE_SERVER__HOST=0.0.0.0

USER 10001:10001
WORKDIR /data
EXPOSE 4000 4318

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/opt/modelsure/bin/python", "/opt/modelsure/healthcheck.py"]

ENTRYPOINT ["/usr/bin/tini", "--", "modelsure"]
CMD ["serve"]
