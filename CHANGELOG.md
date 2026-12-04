# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0a1] - 2026-12-05

First public alpha of the engine.

### Added

- `modelsure` command: `import`, `workloads`, `bench build` and `bench list`, `run`, `results`, `export`, `keys`, `serve`, `ingest`, `worker`, `audit`, `migrate` and `version`.
- Ingest endpoints for the native format (`/ingest/v1/requests`), OpenTelemetry traces in OTLP JSON (`/ingest/v1/traces`) and LiteLLM logs (`/ingest/v1/litellm`), with ingest keys, masking of secrets and personal data, and capped sampling of prompts and answers.
- Importers for native, OpenAI request/response and LiteLLM files.
- Workload grouping, frozen benchmarks, automatic checks, a pairwise judge from a third model family, and paired statistics that answer switch, don't switch or not enough evidence, with early stopping.
- A job worker with a monthly testing budget, retries and graceful shutdown; SQLite by default and Postgres (including Cloud SQL sockets) as an option, with `modelsure db upgrade`.
- Storage for request text and benchmarks in a local folder, Amazon S3 or an S3-compatible store, or Google Cloud Storage, with retention tiers from 0 to 90 days.
- `GET /healthz` on every server, and clean shutdown on SIGTERM in every mode.
- A Python SDK (`modelsure.init()`) that sends a copy of OpenAI and Anthropic client calls in the background.
- A JavaScript and TypeScript SDK.
