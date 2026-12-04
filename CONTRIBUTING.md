# Contributing to ModelSure

Thank you for helping. This guide covers how to set up, what we check, and how changes get merged.

## Before you start

For anything larger than a small fix, open an issue first so we can agree the approach before you spend time on it. Bug reports are most useful with the command you ran, what you expected, what happened, and your versions (`modelsure version`, Python, Node, operating system).

Never include real prompts, customer data or provider keys in an issue, a test or a fixture. Tests run against the fake endpoint in `engine/tests/fakes/` and synthetic traffic.

## Set up

Python (the engine and the Python SDK), with [uv](https://docs.astral.sh/uv/):

```bash
cd engine
uv sync --all-extras
```

Node (the app and the JavaScript SDK), with Node 24 and pnpm 10:

```bash
pnpm install
```

## Checks

Every pull request runs the same checks as CI. Run them locally first.

```bash
# engine/
uv run ruff check .
uv run ruff format --check .
uv run mypy
uv run pytest

# repository root
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

## Writing

- User-facing text is plain language in British English. Say what something means for the reader, not the statistic behind it: "the slowest 5% of answers" rather than a percentile name. `pnpm check-copy` enforces the word list.
- Error messages say what went wrong and what to do next, in one line.
- Python is typed (`mypy --strict`) and formatted with ruff; TypeScript is strict.
- Keep changes focused: one concern per pull request, with tests that would have caught the bug or that show the feature working.

## Pull requests

1. Branch from `main`.
2. Add or update tests and docs alongside the code.
3. Add a line under "Unreleased" in [CHANGELOG.md](CHANGELOG.md) for anything a user would notice.
4. Fill in the pull request template. A maintainer reviews every change before it is merged.

By contributing you agree that your contribution is licensed under the [Apache License 2.0](LICENSE), the same licence as the project.
