# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html) (Python packages spell the same version the PEP 440 way: `0.1.0a1` is `0.1.0-alpha.1`).

## [Unreleased]

## [0.1.0a1] - 2026-12-05

The first public alpha: the engine, the command line, the web app, both SDKs and the deployment files.

### Added

- **Traffic in.** `modelsure import` reads a file, a folder, a glob or a bucket prefix (`s3://`, `gs://`): JSON, JSON Lines or CSV, gzipped or not, in the native, OpenAI, LiteLLM (bucket logs, `generic_api` payloads and `LiteLLM_SpendLogs` exports) and Bedrock invocation log formats, with Azure API Management, Vertex AI, Langfuse and LangSmith exports in beta. Importing again stores nothing twice.
- **Live traffic.** `/ingest/v1/requests` (native), `/ingest/v1/traces` (OpenTelemetry over HTTP, JSON or protobuf, also at `/v1/traces` and `/otlp/v1/traces`), `/ingest/v1/litellm` (LiteLLM's `generic_api` callback) and `/ingest/v1/ping`, on port 4318 and on the app's port. Every reply says how many requests were accepted, kept in full and skipped, and why.
- **Privacy by default.** Secrets are always masked; payment details, government ids and contact details by default; your own patterns under `ingest.mask_patterns`. Only a capped share of prompts and answers is kept (5%, at most 200 per workload per day), for 30 days unless you choose otherwise. Image, audio and video calls are counted, never kept in full.
- **Answers.** Workloads found from names, tags or system prompts; frozen benchmarks; automatic checks; an AI judge from a third maker; paired statistics that answer switch, don't switch or not enough evidence, with early stopping and a monthly testing budget. Cost at today's prices (unknown when no price is known, never guessed) and the speed of the slowest 5% of answers beside each answer.
- **Commands.** `import`, `workloads`, `bench build`, `bench list`, `run`, `results`, `sign-off`, `export` (a LiteLLM config change or a patch), `migrate`, `audit`, `feed status`, `feed import`, `sources`, `purge`, `org purge`, `keys create`, `keys list`, `serve`, `ingest`, `worker`, `db upgrade`, `demo` and `version`.
- **The web app,** served by `modelsure serve` on port 4000, and on demo data by `modelsure demo`.
- **SDKs.** Python (`modelsure.init()`, in the same package) and TypeScript (`modelsure` on npm), for OpenAI, Anthropic and Google Gen AI clients, with OpenTelemetry span processors for apps that already trace.
- **Model feed.** A signed list of models, prices and retirement dates is bundled; with internet a fresh copy is fetched when the one in use is over six hours old, and without it a newer copy can be imported by hand.
- **Running it.** SQLite on one machine, or Postgres (including Cloud SQL) with request text in a folder, S3 or an S3-compatible store, or Cloud Storage. One container image for every role, Docker Compose files, and a Helm chart with example values for GKE, EKS, AKS and on-premise, including air-gapped installs from `make airgap-bundle`.
