# Contributing to ModelSure

Thank you for helping. You do not need to know the whole codebase: most useful changes touch one folder, and this page says which.

For anything larger than a small fix, open an issue first so we can agree the approach before you spend time on it. Never put real prompts, customer data or provider keys in an issue, a test or a fixture: tests run against the fake OpenAI-compatible server in `engine/tests/fakes/` and synthetic traffic, so no keys are needed.

## Set up

You need [uv](https://docs.astral.sh/uv/), Node 24 and pnpm 10 (`corepack enable` provides pnpm).

```bash
git clone https://github.com/modelsure/modelsure.git && cd modelsure
make install        # the engine with every extra, and the JavaScript workspace
make check          # lint, type checks and every test suite: what CI runs
```

[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) shows how the parts fit together.

## Make targets

| Command | What it does |
| --- | --- |
| `make check` | `make lint` then `make test` |
| `make lint` | ruff and mypy for the engine; ESLint and the TypeScript compiler for the app, the SDK and the scripts |
| `make test` | pytest for the engine; Vitest for the app and the SDK; the demo data checks; the contract schema check |
| `make app` | Build the web app into the Python package (needed before `modelsure serve` shows it) |
| `make dist` | Build the wheel and sdist, with the app inside, into `engine/dist/` |
| `make chart-lint` | `helm lint` and a schema check of every example values file (needs `helm` and `kubeconform`) |
| `make demo-site` | The static demo in `dist/demo-site/` |
| `make smoke`, `make helm-e2e` | The image with Docker Compose, and the chart on a kind cluster (need Docker) |
| `make help` | Every target |

To lint before every commit, run `uvx pre-commit install` once ([`.pre-commit-config.yaml`](.pre-commit-config.yaml)). Smaller loops while you work: `cd engine && uv run pytest tests/importers`, `pnpm --filter app test`, `pnpm --filter app dev` (the app on demo data at http://localhost:5173).

## Common changes

### An importer for another log format

Follow the walkthrough in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#adding-an-importer): one module in `engine/src/modelsure/importers/`, one line in `_VENDOR_MODULES`, a fixture with a few redacted lines of a real export, and a test. Mark it `beta=True` unless you tested it against real exports. If you cannot write it yourself, [ask for one](https://github.com/modelsure/modelsure/issues/new?template=importer.yml) with a redacted sample.

### A masking rule

The rules live in one table, used by the server and the Python SDK: `RULES` in `engine/src/modelsure/sdk/scrub.py`. The TypeScript SDK has the same table in `sdk/js/src/scrub.ts`.

1. Add the rule to both tables, in the same position (order matters: specific shapes before general ones), with its category (`secrets`, `payment`, `government_ids`, `contact` or `network`).
2. Add cases to `sdk/test-vectors/scrub.json`: at least one that is masked and one look-alike that is not. Use made-up values only.
3. Run `cd engine && uv run pytest tests/sdk/test_scrub.py tests/test_masking.py` and `pnpm --filter modelsure test`. All three suites read the same vectors, so they fail until both tables agree.
4. Update the "What is masked" table in `engine/README.md`.

### A model, a price or a retirement date

Models, prices and dates come from the model feed, which has its own repository: [modelsure/model-feed](https://github.com/modelsure/model-feed). Open a correction there with a link to the provider's page. Do not edit `engine/src/modelsure/feed/data/` by hand: it is a signed copy, refreshed from that repository before each release.

### A docs fix

Every README is next to the code it describes; `docs/ARCHITECTURE.md` covers the whole. If a command on a page does not work as written, that is a bug: fix the page or the command, and say in the pull request what you ran. Wording follows the rules below.

### The web app

Screens are in `app/src/screens/`, and every screen reads through `app/src/data/DataSource.ts`. A new field travels through the data contract: see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#the-data-contract).

## Conventions

- **Plain language, British English.** Say what something means for the reader, not the statistic behind it: "the slowest 5% of answers", not a percentile name. `app/src/lib/terms.ts` holds the words the app uses and the ones it never uses; the app's tests and `pnpm check-copy` (after `pnpm build`) enforce them.
- **Errors** say what went wrong and what to do next, in one line. Settings refuse unknown keys and suggest the closest one.
- **Python** is typed (`mypy --strict`) and formatted with ruff (line length 100). **TypeScript** is strict and linted with ESLint.
- **Tests** come with every change: a test that would have caught the bug, or that shows the feature working. Nothing calls a real model provider.
- **One concern per pull request.** Add a line under "Unreleased" in [`CHANGELOG.md`](CHANGELOG.md) for anything a user would notice.
- **Never in the request path.** ModelSure receives copies of traffic. A change that would put it between an app and its model is out of scope ([`ROADMAP.md`](ROADMAP.md#not-planned)).

## Good first issues

Issues labelled [`good first issue`](https://github.com/modelsure/modelsure/labels/good%20first%20issue) are small and well described. Some to start with:

- **`modelsure workloads --json`.** `results` has `--json`; `workloads` does not yet. The shape to print is `Workload` in `fixtures/types.ts`, and `engine/src/modelsure/contract.py` already builds it.
- **A masking rule for UK National Insurance numbers**, in the `government_ids` category, following the steps above.
- **Use the current symbol as the app's favicon.** `app/index.html` still points at the retired `brand/logo/favicon.svg`; the replacement is `brand/logo/symbol/symbol-favicon.svg` (see `brand/logo/README.md`).
- **An importer for a gateway or tracing tool you use**, from its documented export format.

## Pull requests

1. Fork, and branch from `main`.
2. Run `make check`.
3. Fill in the pull request template. A maintainer reviews every change before it is merged, and the code owners in `.github/CODEOWNERS` are asked automatically.

Please report security problems privately, as [SECURITY.md](SECURITY.md) describes. Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

By contributing you agree that your contribution is licensed under the [Apache License 2.0](LICENSE), the same licence as the project.
