# ModelSure

ModelSure tells you whether a cheaper or newer model is safe to switch to, using your own production traffic as the test. It builds a private benchmark from the calls your app already makes, runs other models against it, and gives a plain answer per workload: switch, don't switch, or not enough evidence yet.

It only ever receives copies of your traffic, so it is never in your request path. It runs on your laptop, on one machine with Docker, or on Kubernetes, including with no internet at all.

> Status: early alpha (`0.1.0a1`), licensed under [Apache-2.0](LICENSE).

## Quick start

With [uv](https://docs.astral.sh/uv/) installed, one line runs the app on demo data at http://localhost:4100:

```bash
uvx modelsure demo
```

The demo needs no keys and sends nothing anywhere. Press Ctrl-C to stop it. The rest of this page writes commands as `uv run modelsure …` from a clone; with the published package, use `uvx modelsure …` instead.

To run from source you also need Node 24 and pnpm 10 (`corepack enable` provides pnpm):

```bash
git clone https://github.com/modelsure/modelsure.git && cd modelsure
pnpm install && node scripts/build-app.mjs     # build the web app into the Python package, once
cd engine && uv sync --all-extras
uv run modelsure demo                          # the app on demo data at http://localhost:4100
```

## Start from your LiteLLM logs

Point ModelSure at the logs your LiteLLM proxy already writes (the `s3` or `gcs_bucket` logging callback, or a folder of them), and at the proxy itself for calling models. In `engine/`, create `modelsure.yaml`:

```yaml
endpoints:
  - name: litellm
    base_url: http://localhost:4000/v1        # your LiteLLM proxy
    kind: litellm
    api_key_env: LITELLM_API_KEY              # the proxy key is read from this variable
judge:
  # The AI judge: a model the proxy serves, from a maker other than both models compared.
  models:
    - {model: claude-sonnet-4-5, endpoint: litellm, provider: anthropic}
```

Then, with `LITELLM_API_KEY` set:

```bash
uv run modelsure import gs://my-bucket/litellm/     # or s3://…, or a local folder of logs
uv run modelsure workloads                          # what it found, with volume and spend
uv run modelsure bench build support-replies        # freeze a benchmark for one workload
uv run modelsure run support-replies --model gemini-3.6-flash
uv run modelsure results                            # the answer, with cost and speed beside it
```

Buckets are read with your usual cloud credentials (`gcloud auth application-default login`, or the AWS ones). Workloads are named from `metadata.workload` or a `workload:<name>` tag on the proxy's requests, otherwise from the system prompt; use the names `workloads` prints. `bench build` needs at least 20 usable requests from the workload (`bench.min_cases`), and freezes up to 250. To keep the benchmark fresh from live traffic instead, add the `generic_api` callback to the proxy and run `modelsure serve`; [`engine/README.md`](engine/README.md) shows both, and every setting.

## What works today

| | Works today | Not yet |
| --- | --- | --- |
| Traffic in | Files, folders and buckets: native, OpenAI, LiteLLM logs and spend logs, Bedrock invocation logs. Live: LiteLLM `generic_api` callback, OpenTelemetry (JSON or protobuf), Python and TypeScript SDKs | Langfuse, LangSmith, Azure API Management and Vertex AI importers are beta and read exported files only |
| Calling models | Any OpenAI-compatible endpoint: LiteLLM, vLLM, Ollama, OpenRouter, Fireworks, Together, Groq, Azure OpenAI | Bedrock, Vertex AI and the Gemini and Anthropic APIs directly: put a gateway such as LiteLLM in front |
| What is tested | Text and tool calls | Image, video and audio generation: counted, never tested |
| Cost | List prices from the model feed, your own `prices:`, GPU cost per hour for self-hosted models | Prompt caching, batch pricing and reserved capacity; capacity planning for a fixed GPU fleet |
| People | One admin token; a decision records the name you give it | Named users, roles and single sign-on |
| Where it runs | Laptop, Docker Compose, Helm (GKE, EKS, AKS, on-premise, air-gapped) | ModelSure Cloud is opening soon |

[`ROADMAP.md`](ROADMAP.md) lists what is planned.

## Run it for a team

[`deploy/README.md`](deploy/README.md) covers Docker Compose, Helm on any cluster, a step-by-step install on GKE, and installs with no internet access.

## What is in this repository

| Path | What it is |
| --- | --- |
| [`engine/`](engine/) | The Python package and the `modelsure` command: ingest, storage, benchmarks, comparisons, the job worker, the API, and the Python SDK |
| [`app/`](app/) | The web app (React and Vite), served by `modelsure serve` |
| [`sdk/js/`](sdk/js/) | The TypeScript SDK that sends a copy of your model calls to ModelSure |
| [`sdk/test-vectors/`](sdk/test-vectors/) | Cases both SDKs and the server must agree on, such as what gets masked |
| [`fixtures/`](fixtures/) | The data contract ([`types.ts`](fixtures/types.ts)) and the demo data the app and `modelsure demo` show |
| [`deploy/`](deploy/) | Docker Compose, the Helm chart and their end-to-end checks |
| [`brand/`](brand/) | The logo, icons and design tokens the app uses |
| [`scripts/`](scripts/) | Building the app into the package, the plain-language checks and the contract schema |
| [`docs/`](docs/) | [`ARCHITECTURE.md`](docs/ARCHITECTURE.md): how the parts fit, and how to add an engine or an importer |

The full documentation is at [modelsure.dev/docs](https://modelsure.dev/docs).

## Contributing

You are welcome here. [CONTRIBUTING.md](CONTRIBUTING.md) gets you set up in three commands and explains how to add an importer, a masking rule or a docs fix. Please report security problems privately, as [SECURITY.md](SECURITY.md) describes. Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
