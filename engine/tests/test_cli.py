"""The terminal workflow from import to export, as a new user would run it."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import yaml
from click.testing import CliRunner

from fakes import FAKE_PRICES, FakeOpenAI, make_calls, native_batch
from modelsure import __version__
from modelsure.cli import main


@pytest.fixture
def cli(tmp_path: Path, fake_openai: FakeOpenAI) -> tuple[CliRunner, list[str]]:
    config = tmp_path / "modelsure.yaml"
    config.write_text(
        yaml.safe_dump(
            {
                "endpoints": [{"name": "default", "base_url": fake_openai.base_url}],
                "judge": {"models": [{"model": "fake-judge", "provider": "initech"}]},
                "prices": FAKE_PRICES,
                "ingest": {"body_sample_rate": 1.0},
            }
        ),
        encoding="utf-8",
    )
    return CliRunner(), ["--config", str(config), "--data-dir", str(tmp_path / "data")]


def test_version() -> None:
    result = CliRunner().invoke(main, ["version"])
    assert result.output == f"modelsure {__version__}\n"


def test_full_workflow(cli: tuple[CliRunner, list[str]], tmp_path: Path) -> None:
    runner, base = cli
    traffic = tmp_path / "traffic.jsonl"
    traffic.write_text(
        "\n".join(json.dumps(r) for r in native_batch(make_calls(300))["requests"]),
        encoding="utf-8",
    )

    imported = runner.invoke(main, [*base, "import", str(traffic)])
    assert imported.exit_code == 0, imported.output
    assert "Imported 300 requests" in imported.output

    listed = runner.invoke(main, [*base, "workloads"])
    assert "triage-support-tickets" in listed.output and "fake-base" in listed.output

    built = runner.invoke(main, [*base, "bench", "build", "triage-support-tickets"])
    assert built.output.strip() == "Built triage-support-tickets-v1 with 100 cases."

    compared = runner.invoke(
        main,
        [*base, "run", "triage-support-tickets", "--model", "fake-same", "--provider", "globex"],
    )
    assert compared.exit_code == 0, compared.output
    assert "Switch. Quality is within 5 points" in compared.output
    assert "50% cheaper" in compared.output

    table = runner.invoke(main, [*base, "results"])
    assert "Quality vs current (points)" in table.output and "Switch" in table.output
    as_json = json.loads(runner.invoke(main, [*base, "results", "--json"]).output)
    assert (
        as_json[0]["verdict"] == "switch" and as_json[0]["bench_id"] == "triage-support-tickets-v1"
    )

    litellm = tmp_path / "config.yaml"
    litellm.write_text(
        "model_list:\n  - model_name: triage\n    litellm_params:\n      model: openai/fake-base\n"
    )
    diff = runner.invoke(main, [*base, "export", "--config", str(litellm)])
    assert "-      model: openai/fake-base" in diff.output
    assert "+      model: openai/fake-same" in diff.output


def test_expected_failures_print_one_clear_line(cli: tuple[CliRunner, list[str]]) -> None:
    runner, base = cli
    result = runner.invoke(main, [*base, "bench", "build", "nothing-here"])
    assert result.exit_code == 1
    assert result.output == (
        "Error: No workload called 'nothing-here'. Run 'modelsure workloads' to see the list.\n"
    )
    empty = runner.invoke(main, [*base, "results"])
    assert "No results yet" in empty.output


def test_keys_are_shown_once(cli: tuple[CliRunner, list[str]]) -> None:
    runner, base = cli
    created = runner.invoke(main, [*base, "keys", "create", "--name", "ci"])
    assert created.stdout.startswith("msk_ing_")
    listed = runner.invoke(main, [*base, "keys", "list"])
    assert "ci" in listed.output and created.stdout.strip() not in listed.output


def test_serve_explains_when_the_app_is_missing(
    cli: tuple[CliRunner, list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    import sys

    monkeypatch.setitem(sys.modules, "modelsure.api.app", None)
    runner, base = cli
    result = runner.invoke(main, [*base, "serve"])
    assert result.exit_code == 1
