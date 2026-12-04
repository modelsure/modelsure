from __future__ import annotations

from pathlib import Path

import pytest

from modelsure.audit.scanner import file_kind, scan
from modelsure.feed import Feed


def _found(root: Path, feed: Feed, **kwargs: object) -> set[tuple[str, int | None, str, str]]:
    return {(h.file, h.line, h.written, h.kind) for h in scan(root, feed, **kwargs).hits}  # type: ignore[arg-type]


def test_finds_one_model_in_each_kind_of_file(project: Path, feed: Feed) -> None:
    assert _found(project, feed) == {
        ("litellm_config.yaml", 4, "gemini-3.6-flash", "litellm"),
        ("litellm_config.yaml", 7, "gpt-6-luna", "litellm"),
        (".env", 1, "gpt-4.1-mini-2025-04-14", "env"),
        ("docker-compose.yml", 4, "gpt-4o-mini-2024-07-18", "compose"),
        ("k8s/deployment.yaml", 5, "claude-opus-4-5-20251101", "yaml"),
        ("charts/app/values.yaml", 3, "o3", "helm"),
        ("infra/main.tf", 2, "anthropic.claude-opus-4-1-20250805-v1:0", "terraform"),
        ("services/triage/llm.py", 2, "gpt-4.1-mini-2025-04-14", "source"),
        ("web/src/ai.ts", 1, "gemini-3.6-flash", "source"),
    }


def test_never_reports_the_value_of_a_secret(project: Path, feed: Feed) -> None:
    hits = scan(project, feed).hits
    assert not [h for h in hits if (h.file, h.line) in {(".env", 2), ("docker-compose.yml", 5)}]


def test_skips_dependencies_virtualenvs_gitignored_folders_and_comments(
    project: Path, feed: Feed
) -> None:
    files = {h.file for h in scan(project, feed).hits}
    assert not files & {
        "node_modules/some-sdk/index.js",
        ".venv/lib/site.py",
        "generated/client.py",
    }
    assert "README.md" not in files
    assert not [h for h in scan(project, feed).hits if h.model.id in {"gpt-4o", "gpt-4.1"}]


def test_counts_only_the_files_it_reads(project: Path, feed: Feed) -> None:
    assert scan(project, feed).files_scanned == 8


def test_scans_a_single_file(project: Path, feed: Feed) -> None:
    hits = scan(project / "services" / "triage" / "llm.py", feed).hits
    assert [(h.file, h.line) for h in hits] == [("llm.py", 2)]


def test_environment_only_with_env_and_never_secret_names(project: Path, feed: Feed) -> None:
    environ = {
        "OPENAI_MODEL": "gpt-4o-2024-11-20",
        "OPENAI_API_KEY": "gpt-4o-2024-08-06",
        "BEDROCK_MODEL_ID": "us.anthropic.claude-opus-4-1-20250805-v1:0",
        "MODELSURE_TOKEN": "o3",
        "APP_MODEL": "gpt-4o",
        "AZURE_OPENAI_DEPLOYMENT_MODEL": "gpt-4.1-mini",
    }
    without = _found(project, feed, environ=environ)
    with_env = _found(project, feed, include_env=True, environ=environ)
    assert with_env - without == {
        ("env:AZURE_OPENAI_DEPLOYMENT_MODEL", None, "gpt-4.1-mini", "environment"),
        ("env:BEDROCK_MODEL_ID", None, "us.anthropic.claude-opus-4-1-20250805-v1:0", "environment"),
        ("env:OPENAI_MODEL", None, "gpt-4o-2024-11-20", "environment"),
    }
    hosts = {h.file: h.host for h in scan(project, feed, include_env=True, environ=environ).hits}
    assert hosts["env:AZURE_OPENAI_DEPLOYMENT_MODEL"] == "azure"
    assert hosts["env:BEDROCK_MODEL_ID"] == "bedrock"
    assert hosts["env:OPENAI_MODEL"] is None


@pytest.mark.parametrize(
    ("name", "kind"),
    [
        ("config.yaml", "litellm"),
        ("litellm_config.yml", "litellm"),
        (".env.production", "env"),
        ("docker-compose.override.yml", "compose"),
        ("compose.yaml", "compose"),
        ("values-prod.yaml", "helm"),
        ("deployment.yaml", "yaml"),
        ("variables.tfvars", "terraform"),
        ("main.tf.json", "terraform"),
        ("agent.tsx", "source"),
        ("pnpm-lock.yaml", None),
        ("notes.md", None),
    ],
)
def test_file_kinds(name: str, kind: str | None) -> None:
    assert file_kind(Path(name)) == kind


def test_reads_ids_inside_urls_and_router_prefixes(tmp_path: Path, feed: Feed) -> None:
    (tmp_path / "client.py").write_text(
        'URL = "https://generativelanguage.googleapis.com/v1/models/gemini-3.6-flash:generateContent"\n'
        'ROUTED = "bedrock/us.anthropic.claude-opus-4-1-20250805-v1:0"\n'
    )
    assert [h.model.id for h in scan(tmp_path, feed).hits] == [
        "gemini-3.6-flash",
        "anthropic.claude-opus-4-1-20250805-v1:0",
    ]
