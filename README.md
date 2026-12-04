# ModelSure

ModelSure tells you whether a cheaper or newer model is safe to switch to, using your own production traffic as the test. It builds a private benchmark from the calls your app already makes, runs candidate models against it, and gives a plain answer per workload: switch, don't switch, or not enough evidence yet.

> Status: early alpha. The engine is `0.1.0a1`. Licensed under [Apache-2.0](LICENSE).

## What is in this repository

| Path | What it is |
| --- | --- |
| [`engine/`](engine/) | The Python package and the `modelsure` command: ingest, storage, benchmarks, model comparisons, the job worker, and the Python SDK |
| [`sdk/js/`](sdk/js/) | The JavaScript and TypeScript SDK that sends a copy of your model calls to ModelSure |
| [`sdk/test-vectors/`](sdk/test-vectors/) | Shared cases both SDKs must pass, such as what gets masked |
| [`app/`](app/) | The web app (React and Vite) |
| [`fixtures/`](fixtures/) | Example data in the shape the engine produces, used to build and test the app; the contract is [`fixtures/types.ts`](fixtures/types.ts) |
| [`brand/`](brand/) | Logo and brand guidelines |
| [`scripts/`](scripts/) | Repository checks, such as the plain-language copy check |

## Try it

The engine runs on one machine with SQLite and needs only [uv](https://docs.astral.sh/uv/):

```bash
cd engine
uv sync
uv run modelsure import traffic.jsonl     # past requests: native, OpenAI or LiteLLM format
uv run modelsure workloads
uv run modelsure bench build <workload>
uv run modelsure run <workload> --model <candidate>
uv run modelsure results
```

[`engine/README.md`](engine/README.md) covers settings, live traffic and the server. To send live traffic from your app, use the Python SDK (`import modelsure; modelsure.init()`) or the [JavaScript SDK](sdk/js/README.md).

The web app and SDK use Node 24 and pnpm:

```bash
pnpm install
pnpm dev
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems privately, as described in [SECURITY.md](SECURITY.md). Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
