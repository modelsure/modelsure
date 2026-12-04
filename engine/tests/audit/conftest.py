from __future__ import annotations

import datetime as dt
import json
import textwrap
from pathlib import Path

import pytest

from modelsure.feed import Feed, load_bundled

TODAY = dt.date(2026, 12, 5)

#: A small repository with one model id in each kind of file the audit reads, plus decoys it must
#: skip.
PROJECT = {
    "litellm_config.yaml": """\
        model_list:
          - model_name: summarise
            litellm_params:
              model: vertex_ai/gemini-3.6-flash
          - model_name: triage
            litellm_params:
              model: openai/gpt-6-luna
              api_key: os.environ/OPENAI_API_KEY
        """,
    ".env": """\
        OPENAI_MODEL=gpt-4.1-mini-2025-04-14
        OPENAI_API_KEY=sk-gpt-4o-2024-08-06-looks-like-a-model
        """,
    "docker-compose.yml": """\
        services:
          app:
            environment:
              - MODEL_NAME=gpt-4o-mini-2024-07-18
              - ANTHROPIC_API_KEY=claude-opus-4-5-20251101
        """,
    "k8s/deployment.yaml": """\
        spec:
          containers:
            - env:
                - name: LLM_MODEL
                  value: "claude-opus-4-5-20251101"
        """,
    "charts/app/values.yaml": """\
        llm:
          # model: gpt-4.1 was the old default
          model: o3
        """,
    "infra/main.tf": """\
        resource "aws_bedrock_agent" "triage" {
          foundation_model = "anthropic.claude-opus-4-1-20250805-v1:0"
        }
        """,
    "services/triage/llm.py": """\
        # gpt-4o in a comment is not a use
        MODEL = "gpt-4.1-mini-2025-04-14"
        """,
    "web/src/ai.ts": """\
        export const model = "gemini-3.6-flash";
        """,
    "node_modules/some-sdk/index.js": 'const fallback = "gpt-4o";\n',
    ".venv/lib/site.py": 'DEFAULT = "gpt-4o"\n',
    "generated/client.py": 'MODEL = "gpt-4o"\n',
    ".gitignore": "generated/\n",
    "README.md": "We use gpt-4o everywhere.\n",
}


def write_tree(root: Path, files: dict[str, str]) -> Path:
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(textwrap.dedent(text))
    return root


@pytest.fixture
def project(tmp_path: Path) -> Path:
    return write_tree(tmp_path / "project", PROJECT)


@pytest.fixture(scope="session")
def feed() -> Feed:
    return load_bundled()


@pytest.fixture(autouse=True)
def _no_network(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Every command in these tests runs on the bundled feed, with a private data folder."""
    monkeypatch.setenv("MODELSURE_FEED", "off")
    monkeypatch.setenv("MODELSURE_DATA_DIR", str(tmp_path / "data"))


def traffic(path: Path, rows: list[tuple[str, str, int, int]]) -> Path:
    """Write a native JSONL export, one (model, system prompt, input, output tokens) per request."""
    lines = []
    for i, (model, system, input_tokens, output_tokens) in enumerate(rows):
        lines.append(
            json.dumps(
                {
                    "id": f"r{i}",
                    "ts": "2026-12-01T10:00:00Z",
                    "model": model,
                    "messages": [
                        {"role": "system", "content": system},
                        {"role": "user", "content": f"ticket {i}"},
                    ],
                    "response": {"content": "billing"},
                    "usage": {"input_tokens": input_tokens, "output_tokens": output_tokens},
                    "latency": {"total_ms": 800},
                }
            )
        )
    path.write_text("\n".join(lines) + "\n")
    return path
