# ModelSure engine

ModelSure tells you whether a cheaper or newer model is safe to switch to, using your own production traffic as the test. This folder is the Python package: it receives traffic, groups it into workloads, freezes benchmarks from it, runs candidate models against them and gives a plain answer — switch, don't switch, or not enough evidence yet.

> Status: early alpha (`0.1.0a1`). Licensed under Apache-2.0.

## Quick start

You need [uv](https://docs.astral.sh/uv/) and Python 3.11 or newer.

```bash
cd engine
uv sync                                   # install the package and its tools
uv run modelsure --help                   # every command, in one list
```

Bring in past traffic. ModelSure reads its own format, OpenAI request/response pairs and LiteLLM logs, as JSON or JSON Lines (gzip is fine), and works out the format itself:

```bash
uv run modelsure import traffic.jsonl
uv run modelsure workloads                # what it found, with volume and spend
uv run modelsure bench build <workload>   # freeze a benchmark from that workload's traffic
```

Tell ModelSure where to call models. Any OpenAI-compatible endpoint works, including a LiteLLM proxy. Put this in `modelsure.yaml` next to where you run the commands:

```yaml
endpoints:
  - name: default
    base_url: https://api.openai.com/v1
    api_key_env: OPENAI_API_KEY           # the key is read from this environment variable
budget:
  max_run_usd: 25                         # one comparison never spends more than this
```

Then compare and act on the answer:

```bash
uv run modelsure run <workload> --model gpt-5-mini
uv run modelsure results                  # one line per model tested
uv run modelsure export --config litellm/config.yaml   # the config change, as a diff
```

To receive live traffic instead, create a key and start the server:

```bash
uv run modelsure keys create --name my-service
uv run modelsure serve                    # app, API and ingest on http://127.0.0.1:4000
```

Send requests to `/ingest/v1/requests` (the ModelSure SDKs do this for you), OpenTelemetry traces in OTLP JSON to `/ingest/v1/traces`, or LiteLLM logs to `/ingest/v1/litellm`. Only a small share of prompts and answers is kept (5%, at most 200 per workload per day), secrets and personal data are masked before anything is stored, and every request still counts towards volume and spend.

`modelsure migrate` and `modelsure audit` answer the wider question of which models your code uses and when each is retired.

## Settings

Defaults suit one machine. Change them in `modelsure.yaml` or with environment variables, and any nested setting as `MODELSURE_SECTION__KEY` (for example `MODELSURE_INGEST__BODY_SAMPLE_RATE=0.02`). The ones a deployment usually sets:

| Variable | Default | What it does |
| --- | --- | --- |
| `MODELSURE_DATA_DIR` | `~/.modelsure` | The only folder ModelSure writes to |
| `MODELSURE_DATABASE_URL` | SQLite in the data folder | `postgresql://user:pass@host/db?sslmode=require`, or for a Cloud SQL socket `postgresql://user:pass@/db?host=/cloudsql/<instance>` (needs the `postgres` extra) |
| `MODELSURE_BLOB_URL` | `blobs/` in the data folder | Where request text and benchmarks live: a folder, `s3://bucket/prefix` (the `s3` extra; `AWS_ENDPOINT_URL_S3` for S3-compatible stores) or `gs://bucket/prefix` (the `gcs` extra) |
| `MODELSURE_MODE` | `all` | What `modelsure serve` runs: `all`, `api`, `ingest` or `worker` |
| `MODELSURE_SERVER__HOST`, `__PORT`, `__INGEST_PORT` | `127.0.0.1`, `4000`, `4318` | Where to listen |
| `MODELSURE_INGEST__RETENTION_DAYS` | `30` | Days request text is kept (1, 7, 14, 30, 60 or 90; 0 deletes it once a benchmark is built) |
| `MODELSURE_WORKER__SHUTDOWN_GRACE_S` | `30` | How long running jobs and requests get to finish on shutdown |

Install extras with `uv sync --extra postgres --extra s3` (or `pip install 'modelsure[postgres,gcs]'`). Run `modelsure db upgrade` before starting a new version; it is safe to run repeatedly and from several places at once. Every server answers `GET /healthz`, and every mode stops cleanly on SIGTERM. See `src/modelsure/config.py` for the full list.

## Folder map

| Path | What it does |
| --- | --- |
| `src/modelsure/cli.py` | The `modelsure` command |
| `src/modelsure/config.py` | Settings: defaults, YAML, environment |
| `src/modelsure/store/` | Database tables, migrations, blob storage and every query |
| `src/modelsure/ingest/` | The ingest endpoints, wire formats, masking, sampling and workload grouping |
| `src/modelsure/importers/` | Importing traffic from files |
| `src/modelsure/providers/` | Calling OpenAI-compatible endpoints, and model prices |
| `src/modelsure/eval/` | The engine interface and the built-in `baseline` engine: benchmarks, checks, judging, statistics |
| `src/modelsure/worker/` | The job queue, testing budget and the worker loop |
| `src/modelsure/sdk/` | The Python SDK that sends traffic to ModelSure |
| `tests/fakes/` | A fake OpenAI-compatible server and synthetic traffic, for tests that never touch a real provider |

## Development

```bash
uv sync --all-extras
uv run ruff check . && uv run ruff format --check .
uv run mypy
uv run pytest
```

Tests run offline against the fake server in `tests/fakes/`; no provider keys are needed.

Engines are plug-ins. A package can register its own under the `modelsure.engines` entry-point group and be chosen with `engine: <name>` in `modelsure.yaml`; see `src/modelsure/eval/__init__.py` for the interface.
