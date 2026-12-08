# How ModelSure fits together

This page is for people changing ModelSure. It covers how a request travels from your app to an answer, where each part lives, and the three places built for extension: evaluation engines, importers and the data contract between the engine and the app. For using ModelSure, start with the [README](../README.md).

## From a request to an answer

```text
 your app ──(copy, after the call returns)──┐
 LiteLLM generic_api callback ──────────────┤
 OpenTelemetry exporter ────────────────────┼──► ingest (:4318, or :4000/ingest)  ─┐
 log files and buckets ── modelsure import ─┘    ingest/  importers/               │
                                                                                   ▼
                     mask ► group into workloads ► sample what is kept in full ► store
                     ingest/masking.py  ingest/grouping.py  ingest/sampling.py     store/
                                                                                   │
                                                  job queue in the database ◄──────┘
                                                  worker/
                                                     │  discover_workloads
                                                     │  freeze_benchmark ─► engine.freeze_benchmark
                                                     │  estimate         ─► engine.estimate
                                                     │  run              ─► engine.run, engine.noise_floor
                                                     ▼                        │
                                                  results, costs, export      ▼ calls models through
                                                     │                    providers/ (OpenAI-compatible)
                       ┌─────────────────────────────┴──────────────────┐
                       ▼                                                ▼
           the command line (cli.py)                      /api/v1 (api/) ─► the web app (app/)
```

1. **In.** Every lane turns what it receives into the same `RequestRecord` (`ingest/record.py`): the wire formats in `ingest/formats/` (native, OpenAI, LiteLLM, OpenTelemetry), the file importers in `importers/`. ModelSure is never in your request path; it only receives copies.
2. **Masked before anything is written.** `ingest/masking.py` applies the rules in `sdk/scrub.py`, the same table the Python and TypeScript SDKs apply on your side.
3. **Grouped and sampled.** `ingest/grouping.py` names the workload (an explicit name, framework run names, LiteLLM tags, or a fingerprint of the system prompt and tools). `ingest/sampling.py` keeps a capped share of prompts and answers in full; every request still counts towards volume and spend.
4. **Stored.** `store/` holds rows in SQLite or Postgres (SQLAlchemy, with forward-only migrations in `store/migrations.py`) and request text, benchmarks and outputs in a folder, S3 or Cloud Storage (`store/blobs.py`).
5. **Jobs.** Slow work goes through a queue kept in the same database (`worker/queue.py`), so there is no extra service. `worker/jobs.py` has one handler per job kind; each is safe to retry. `modelsure serve` runs a worker in-process; `MODELSURE_MODE=worker` runs one on its own.
6. **The engine.** Freezing benchmarks, estimating, running comparisons and measuring the noise floor are delegated to an **engine** chosen by the `engine:` setting. The engine gets plain data and a pool of model clients, never the database. The built-in one is `baseline` (`eval/baseline/`).
7. **Out.** `actions.py` holds the operations both the command line and the API offer, so they cannot drift apart. `contract.py` shapes stored rows into the types in `fixtures/types.ts`, which is what the web app reads through `/api/v1`. `export.py` turns answers into a LiteLLM config change.

The model feed (`feed/`) sits beside this: a signed list of models, prices and retirement dates, bundled in the package, refreshed when the copy in use is over six hours old, used by cost, `audit` and `migrate`.

## Where things live

| Path (under `engine/src/modelsure/`) | What it does |
| --- | --- |
| `cli.py` | The `modelsure` command (click) |
| `config.py` | Settings: defaults, `modelsure.yaml`, `MODELSURE_*` variables. Unknown keys are refused with a "did you mean" |
| `ingest/` | The ingest endpoints (`router.py`), wire formats, masking, workload grouping, sampling, modality detection |
| `importers/` | `modelsure import`: files, folders, globs and buckets; one module per vendor format |
| `store/` | Tables, migrations, every query (`repo.py`) and blob storage |
| `worker/` | The job queue, the job handlers, the monthly testing budget and the worker loop |
| `eval/` | The engine interface (`__init__.py`), its data types (`types.py`), judge selection and the `baseline` engine |
| `providers/` | Calling OpenAI-compatible endpoints, and prices |
| `feed/` | Loading, verifying and caching the model feed |
| `audit/` | `modelsure audit` and `modelsure migrate`: which models your code uses, and what replaces them |
| `api/` | The FastAPI app: `/api/v1`, sign-in (`auth.py`: the local admin, or a pluggable provider on Cloud), the demo server and the built web app (`static/`, git-ignored) |
| `sdk/` | The Python SDK (`modelsure.init()`), including the masking rules |
| `actions.py`, `contract.py`, `costs.py`, `export.py`, `report.py`, `suggest.py` | Shared operations, the app's data shapes, cost, exports, terminal text, model suggestions |

Outside the engine: `app/` is the React web app, `sdk/js/` the TypeScript SDK, `sdk/test-vectors/` the cases both SDKs and the server must agree on, `fixtures/` the data contract and the demo data, and `deploy/` the image, Compose files and Helm chart.

## Adding an evaluation engine

An engine is any object that matches the `modelsure.eval.Engine` protocol:

```python
class Engine(Protocol):
    name: str
    version: str

    def freeze_benchmark(self, workload, requests, *, version, target_cases, margin_pts, created_at) -> Benchmark: ...
    def estimate(self, bench, contender, *, judge) -> Estimate: ...
    async def run(self, bench, contender, *, judge, clients, options, baseline=None, progress=None) -> RunResult: ...
    async def noise_floor(self, bench, baseline, *, clients, cases, seed=0) -> NoiseFloor: ...
```

The argument and return types are in `modelsure.eval.types`, and the full signatures with their docstrings in `modelsure/eval/__init__.py`. ModelSure finds engines through the `modelsure.engines` entry-point group and picks one by name with `engine: <name>` in `modelsure.yaml` (or `MODELSURE_ENGINE`).

A complete example: an engine that reuses the built-in one but freezes benchmarks of at most 40 cases, for a quick first look. Two files in a folder next to your clone:

`modelsure-quick/pyproject.toml`

```toml
[project]
name = "modelsure-quick"
version = "0.1.0"
dependencies = ["modelsure"]

[project.entry-points."modelsure.engines"]
quick = "modelsure_quick:QuickEngine"

[build-system]
requires = ["hatchling"]
build-backend = "hatchling.build"
```

`modelsure-quick/src/modelsure_quick/__init__.py`

```python
"""A ModelSure engine that freezes small benchmarks, for a fast first look."""

from modelsure.eval.baseline import BaselineEngine


class QuickEngine(BaselineEngine):
    """The built-in engine, with benchmarks capped at 40 cases."""

    name = "quick"
    version = "0.1.0"

    def freeze_benchmark(self, workload, requests, *, target_cases, **kwargs):
        return super().freeze_benchmark(
            workload, requests, target_cases=min(target_cases, 40), **kwargs
        )
```

Install it next to ModelSure and check it is found:

```bash
cd engine
uv pip install -e ../../modelsure-quick
uv run --no-sync python -c "from modelsure.eval import Engine, load_engine; e = load_engine('quick'); print(e.name, isinstance(e, Engine))"
# quick True
```

(`--no-sync` matters: a plain `uv run` puts the environment back to the lock file and removes the plug-in. Outside a development checkout, `pip install modelsure-quick` next to `modelsure` is all it takes.) Then add `engine: quick` to `modelsure.yaml`, and `modelsure bench build <workload>` says `Built <workload>-v1 with 40 cases.` Every run records the name of the engine that produced it.

An engine written from scratch must return a sealed benchmark from `freeze_benchmark`, must respect `options` in `run` (`max_cases`, early stopping, the minimum number of cases), and should call `progress(done, total)` as cases finish so the app can show it. Read `eval/baseline/` for how the built-in engine does each of these.

## Adding an importer

An importer teaches `modelsure import` one file shape. It is two small functions, registered once:

- `sniff(item) -> bool` looks at the first item of a file and says whether the shape is its own;
- `parse_item(item) -> RequestRecord | None` turns one item into a record, `None` for items that are not model calls (embeddings, health checks), or raises `RecordError` with a short reason, which the command line counts and reports.

Shapes that spread one call over several rows (Azure API Management) add a `combine` step. Set `beta=True` until the importer has been checked against real exports: the command line then says so after every import.

A walkthrough, for a made-up "Example Gateway" that logs one JSON object per call. In `engine/`:

**1. The importer**, `src/modelsure/importers/example_gateway.py`:

```python
"""Example Gateway request logs: one JSON object per call, as its log export writes them.

The fields, from the gateway's documentation: ``logged_at``, ``model``, ``system``, ``prompt``,
``completion``, ``usage`` (``input``, ``output``), ``latency_ms``, ``status`` and ``app``.
"""

from __future__ import annotations

from typing import Any

from modelsure.importers.registry import Importer, register
from modelsure.ingest.record import RecordError, RequestRecord, as_float, as_int, to_datetime


def is_example_gateway(item: dict[str, Any]) -> bool:
    return "logged_at" in item and "completion" in item


def parse_example_gateway(item: Any) -> RequestRecord | None:
    if not isinstance(item, dict) or not item.get("model"):
        raise RecordError("no model")
    messages = []
    if item.get("system"):
        messages.append({"role": "system", "content": str(item["system"])})
    messages.append({"role": "user", "content": str(item.get("prompt") or "")})
    usage = item.get("usage") or {}
    return RequestRecord(
        ts=to_datetime(item["logged_at"]),
        model=str(item["model"]),
        messages=messages,
        response_content=item.get("completion"),
        input_tokens=as_int(usage.get("input")),
        output_tokens=as_int(usage.get("output")),
        total_ms=as_float(item.get("latency_ms")),
        status="ok" if item.get("status", "ok") == "ok" else "error",
        workload=item.get("app") or None,
    )


register(
    Importer(
        name="example-gateway",
        description="Example Gateway request logs",
        sniff=is_example_gateway,
        parse_item=parse_example_gateway,
        beta=True,
    )
)
```

Messages use the OpenAI chat shape, because every replay goes to an OpenAI-compatible endpoint; `ingest/record.py` has helpers for tools, tool calls and media.

**2. Load it.** Add `"example_gateway"` to `_VENDOR_MODULES` in `src/modelsure/importers/__init__.py`. Importers registered later are tried first, so a specific shape wins over a general one.

**3. A fixture and a test.** Put a few lines of a real export, with every name and secret replaced, in `tests/fixtures/importers/example_gateway/export.jsonl`, then add `tests/importers/test_example_gateway.py`:

```python
"""Example Gateway request logs."""

from __future__ import annotations

from modelsure.importers import detect, import_file
from modelsure.ingest import IngestService
from modelsure.store import DEFAULT_ORG

from .conftest import fixture

LOG = fixture("example_gateway", "export.jsonl")


def test_detected() -> None:
    assert detect(LOG).name == "example-gateway"


def test_imported(service: IngestService) -> None:
    result = import_file(service, DEFAULT_ORG, LOG)
    assert result.accepted == 2
```

**4. Run it.**

```bash
uv run pytest tests/importers/test_example_gateway.py      # 2 passed
uv run modelsure import tests/fixtures/importers/example_gateway/export.jsonl
# Imported 2 requests from export.jsonl (2 kept in full, 1 workload).
# The example-gateway format is in beta: it follows the vendor's documented shape. …
uv run modelsure workloads                                  # ticket-sorter, gpt-5-mini, 2 requests
```

Then list the format in `engine/README.md` and the README's "What works today" table, and add a line to `CHANGELOG.md`. The real importers in `importers/` (Bedrock, Vertex AI, Langfuse, LangSmith, Azure API Management) show streaming, tool calls, media and split rows.

## The data contract

The web app and the engine share one set of types: [`fixtures/types.ts`](../fixtures/types.ts), plus the method signatures in [`app/src/data/DataSource.ts`](../app/src/data/DataSource.ts).

- The app reads everything through the `DataSource` interface. `FixtureDataSource` plays the demo data in `fixtures/data/`; `HttpDataSource` calls `/api/v1` on `modelsure serve`, one route per method (`engine/src/modelsure/api/v1.py`).
- The engine builds those shapes in `engine/src/modelsure/contract.py`.
- `node scripts/contract-schema.mjs` reads both TypeScript files with the TypeScript compiler and writes JSON Schemas to `engine/tests/api/contract.schema.json`. The engine's API tests (`engine/tests/api/`) check every answer against them, so a field the app expects and the engine does not send fails a test.

To change the contract:

```bash
# 1. edit fixtures/types.ts (and DataSource.ts for a new method)
node scripts/contract-schema.mjs            # 2. regenerate the schema
node fixtures/generate.mjs --check          # 3. regenerate and check the demo data, if it should carry the field
cd engine && uv run pytest tests/api        # 4. the engine's answers against the new schema
```

`make test` runs `node scripts/contract-schema.mjs --check`, which fails when the committed schema is out of date. Fields may be added freely; removing or renaming one means changing the app, the engine and the demo data in the same pull request.
