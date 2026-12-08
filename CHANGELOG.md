# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html) (Python packages spell the same version the PEP 440 way: `0.1.0a1` is `0.1.0-alpha.1`).

## [Unreleased]

### Added

- **Pluggable sign-in for Cloud deployments.** `MODELSURE_SIGN_IN_PROVIDER=<module>:<factory>` names a sign-in provider that `create_app` loads at start; a wrong name stops the server with a sentence saying what is wrong, and Cloud without one still answers 501. A provider may mount its own routes under `/auth/`, redirect page loads (for example to `/login`), and list the ways of signing in it offers, which the web app's log-in page shows as buttons; the app's Log out posts to `/auth/sign-out`. Self-hosted installs are unchanged.

### Fixed

- `export` no longer adds a second entry when run again, never writes two identical deployments, keeps the provider prefix, `api_key` and the rest of `litellm_params` of the entry it copies, edits a shared model name in place only when every workload calling it moves, and leaves comments, quoting and unrelated entries untouched. Run twice, the second run says the config already has the change.
- ModelSure's own test calls carry an `x-modelsure-run` header, `user: "modelsure-test"` and, through a LiteLLM proxy, the tag `modelsure-test`; live traffic and imports drop them as "ModelSure's own test call" instead of storing test answers as traffic.
- Retention counts from when ModelSure received a request, so imported history is no longer deleted at the next clean-up. Text of test cases in a workload's current benchmark is kept while it is current, except at retention 0.
- A model too slow for a workload's speed limit is never recommended: the answer line says why, `results`, plans, the Home dashboard and `export` rank or leave it out, and `sign-off` refuses it. Speed limits are read when results are shown, so a changed limit applies to runs already made.
- Prices come from the host that bills a model (the feed, `prices:` or `self_hosting:`), never another host's; through a LiteLLM proxy the model's prefix or `deployments:` names the host, and a closed model costs its maker's list price. An open-weight model on Fireworks is no longer priced at its maker's list price. The `dashscope/` prefix is read as Alibaba's own API.
- `migrate` without `--input` uses the traffic already stored and each workload's current benchmark, and says so; with nothing stored it stops and says how to import. Every benchmark it builds is reported with the one it replaces.
- Importing the same requests under another file name, or ones already received live, stores nothing twice, and adds no empty source. LiteLLM logs are no longer mistaken for Langfuse exports, and Langfuse `observations` exports are recognised in every spelling.
- `results` shows today's speed limits and cost, never the values stored with the run.
- The app's ingest address names the ingest port (4318) when the app runs on another port.
- `audit` suggests `modelsure migrate …`, or `uvx modelsure migrate …` only when started through `uvx`.
- The SDKs' warning about a missing or refused key says "ingest key".
- Every count in command output is written in the singular or plural as it should be ("1 workload", "2 benchmarks").
- Every ingest reply, not only OpenTelemetry ones, carries the `X-ModelSure-*` count headers.
- `run` says when the testing cost leaves out a model's own calls because it has no price.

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
