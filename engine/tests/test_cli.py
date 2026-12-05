"""The terminal workflow from import to export, as a new user would run it."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import yaml
from click.testing import CliRunner

from fakes import FAKE_PRICES, FakeOpenAI, litellm_batch, make_calls, native_batch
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
    # Only one of the three workloads on fake-base passes: the shared entry stays as it is and the
    # passing workload gets an entry of its own.
    assert "-      model:" not in diff.output
    assert "# was fake-base" in diff.output
    assert "+      model: openai/fake-same" in diff.output
    assert "latest Switch answer" in diff.output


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


def test_a_model_without_a_price_is_tested_and_its_cost_filled_in_later(
    cli: tuple[CliRunner, list[str]], tmp_path: Path
) -> None:
    runner, base = cli
    config_path = Path(base[1])
    config = yaml.safe_load(config_path.read_text(encoding="utf-8"))
    del config["prices"]["fake-same"]
    config_path.write_text(yaml.safe_dump(config), encoding="utf-8")
    traffic = tmp_path / "traffic.jsonl"
    traffic.write_text(
        "\n".join(json.dumps(r) for r in native_batch(make_calls(300))["requests"]),
        encoding="utf-8",
    )
    assert runner.invoke(main, [*base, "import", str(traffic)]).exit_code == 0
    runner.invoke(main, [*base, "bench", "build", "triage-support-tickets"])

    compared = runner.invoke(main, [*base, "run", "triage-support-tickets", "--model", "fake-same"])
    assert compared.exit_code == 0, compared.output
    assert "Switch" in compared.output
    assert "Cost:       unknown. No price is known for fake-same." in compared.output
    before = json.loads(runner.invoke(main, [*base, "results", "--json"]).output)
    assert before[0]["cost_delta_pct"] is None

    # A price added afterwards is used for the same run; nothing is stored as 0%.
    config["prices"]["fake-same"] = {"input": 0.5, "output": 2.0}
    config_path.write_text(yaml.safe_dump(config), encoding="utf-8")
    after = json.loads(runner.invoke(main, [*base, "results", "--json"]).output)
    assert after[0]["cost_delta_pct"] == pytest.approx(-50, abs=1)


def _compared(cli: tuple[CliRunner, list[str]], tmp_path: Path) -> None:
    runner, base = cli
    traffic = tmp_path / "traffic.jsonl"
    traffic.write_text(
        "\n".join(json.dumps(r) for r in native_batch(make_calls(300))["requests"]),
        encoding="utf-8",
    )
    assert runner.invoke(main, [*base, "import", str(traffic)]).exit_code == 0
    runner.invoke(main, [*base, "bench", "build", "triage-support-tickets"])
    for model in ("fake-same", "fake-worse"):
        runner.invoke(main, [*base, "run", "triage-support-tickets", "--model", model])


def test_sign_off_records_who_approved_and_export_uses_it(
    cli: tuple[CliRunner, list[str]], tmp_path: Path
) -> None:
    runner, base = cli
    _compared(cli, tmp_path)
    refused = runner.invoke(
        main,
        [*base, "sign-off", "triage-support-tickets", "--model", "fake-worse",
         "--by", "Head of support", "--note", "Cheaper."],
    )  # fmt: skip
    assert refused.exit_code == 1
    assert "Only a Switch answer can be signed off" in refused.output

    recorded = runner.invoke(
        main,
        [*base, "sign-off", "triage-support-tickets", "--model", "fake-same",
         "--by", "Head of support", "--note", "Same answers, half the price."],
    )  # fmt: skip
    assert recorded.exit_code == 0, recorded.output
    assert "approved by Head of support" in recorded.output
    exported = runner.invoke(main, [*base, "export"])
    assert "No decision is recorded yet" not in exported.output
    assert "model: openai/fake-same" in exported.output


def test_sources_lists_the_import(cli: tuple[CliRunner, list[str]], tmp_path: Path) -> None:
    runner, base = cli
    assert "No sources yet" in runner.invoke(main, [*base, "sources"]).output
    _compared(cli, tmp_path)
    listed = runner.invoke(main, [*base, "sources"]).output
    assert "traffic.jsonl" in listed and "300" in listed


def test_purge_asks_first_and_deletes_one_workload(
    cli: tuple[CliRunner, list[str]], tmp_path: Path
) -> None:
    runner, base = cli
    _compared(cli, tmp_path)
    unasked = runner.invoke(main, [*base, "purge", "triage-support-tickets"])
    assert unasked.exit_code == 1 and "add --yes" in unasked.output
    done = runner.invoke(main, [*base, "purge", "triage-support-tickets", "--yes"])
    assert done.exit_code == 0, done.output
    assert done.output.startswith("Deleted 1 workload, ")
    assert "triage-support-tickets" not in runner.invoke(main, [*base, "workloads"]).output
    everything = runner.invoke(main, [*base, "org", "purge", "--yes"])
    assert everything.exit_code == 0, everything.output
    assert "No sources yet" in runner.invoke(main, [*base, "sources"]).output


def test_import_is_on_the_audit_log(cli: tuple[CliRunner, list[str]], tmp_path: Path) -> None:
    from modelsure.config import load_settings
    from modelsure.store import DEFAULT_ORG, Store

    _, base = cli
    _compared(cli, tmp_path)
    settings = load_settings(Path(base[1])).model_copy(update={"data_dir": Path(base[3])})
    store = Store.open(settings)
    try:
        actions = [e["action"] for e in store.list_audit(DEFAULT_ORG)]
    finally:
        store.close()
    assert "source.imported" in actions


def test_merge_into_joins_one_workload_into_another(
    cli: tuple[CliRunner, list[str]], tmp_path: Path
) -> None:
    runner, base = cli
    config_path = Path(base[1])
    config = yaml.safe_load(config_path.read_text(encoding="utf-8"))
    config["workloads"] = {
        "friendly-support-halden": {"merge_into": "triage-support-tickets"},
    }
    config_path.write_text(yaml.safe_dump(config), encoding="utf-8")
    traffic = tmp_path / "traffic.jsonl"
    traffic.write_text(
        "\n".join(json.dumps(r) for r in native_batch(make_calls(90))["requests"]),
        encoding="utf-8",
    )
    assert runner.invoke(main, [*base, "import", str(traffic)]).exit_code == 0
    listed = runner.invoke(main, [*base, "workloads"]).output
    assert "friendly-support-halden" not in listed
    triage = next(line for line in listed.splitlines() if line.startswith("triage"))
    assert "60" in triage.split()


def test_import_reads_a_folder_and_says_what_it_skipped(
    cli: tuple[CliRunner, list[str]], tmp_path: Path
) -> None:
    runner, base = cli
    folder = tmp_path / "history"
    folder.mkdir()
    rows = native_batch(make_calls(6))["requests"]
    (folder / "a.jsonl").write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")
    first = runner.invoke(main, [*base, "import", str(folder)])
    assert first.exit_code == 0, first.output
    assert "Imported 6 requests from history (6 kept in full, 3 workloads)." in first.output
    again = runner.invoke(main, [*base, "import", str(folder)])
    assert "Skipped 6: already received." in again.output


def test_import_fails_when_nothing_can_be_tested(
    cli: tuple[CliRunner, list[str]], tmp_path: Path
) -> None:
    runner, base = cli
    rows = native_batch(make_calls(3))["requests"]
    for row in rows:
        row.update(metadata_only=True, messages=None, response={})
    path = tmp_path / "counts-only.jsonl"
    path.write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")
    result = runner.invoke(main, [*base, "import", str(path)])
    assert result.exit_code == 1
    assert "None of the 3 requests kept their prompt and answer" in result.output


def test_import_help_names_every_format() -> None:
    from modelsure.importers import importers

    shown = "".join(CliRunner().invoke(main, ["import", "--help"]).output.split())
    assert [i.name for i in importers() if i.name not in shown] == []


LITELLM_CONFIG = """\
model_list:
  # every bot calls "chat"
  - model_name: chat
    litellm_params:
      model: openai/fake-base
      api_key: os.environ/OPENAI_API_KEY
      timeout: 30
  - model_name: cheap
    litellm_params:
      model: openai/fake-same
      api_key: os.environ/OPENAI_API_KEY
general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
"""


def test_export_from_litellm_logs_is_valid_and_idempotent(
    cli: tuple[CliRunner, list[str]], tmp_path: Path
) -> None:
    runner, base = cli
    logs = tmp_path / "litellm.jsonl"
    logs.write_text(
        "\n".join(json.dumps(p) for p in litellm_batch(make_calls(300), model_group="chat")),
        encoding="utf-8",
    )
    assert runner.invoke(main, [*base, "import", str(logs)]).exit_code == 0
    runner.invoke(main, [*base, "bench", "build", "triage-support-tickets"])
    runner.invoke(main, [*base, "run", "triage-support-tickets", "--model", "fake-same"])
    signed = runner.invoke(
        main,
        [*base, "sign-off", "triage-support-tickets", "--model", "fake-same",
         "--by", "Head of support", "--note", "Same answers."],
    )  # fmt: skip
    assert signed.exit_code == 0, signed.output
    config = tmp_path / "config.yaml"
    config.write_text(LITELLM_CONFIG, encoding="utf-8")

    diff = runner.invoke(main, [*base, "export", "--config", str(config)]).output
    # Three workloads call "chat" and one moves: "chat" stays, the mover gets its own entry,
    # called the way the existing "cheap" entry calls the same model.
    assert "+  - model_name: triage-support-tickets  # was chat" in diff
    assert "+      model: openai/fake-same" in diff
    assert "+      api_key: os.environ/OPENAI_API_KEY" in diff
    assert "-" + " " * 6 not in diff
    added = [line[1:] for line in diff.splitlines() if line.startswith("+") and line[1:2] == " "]
    after = LITELLM_CONFIG.replace("general_settings:", "\n".join(added) + "\ngeneral_settings:")
    entries = yaml.safe_load(after)["model_list"]
    assert [e["model_name"] for e in entries] == ["chat", "cheap", "triage-support-tickets"]

    config.write_text(after, encoding="utf-8")
    again = runner.invoke(main, [*base, "export", "--config", str(config)])
    assert again.output.endswith("# config.yaml already has this change.\n")

    patch = runner.invoke(main, [*base, "export", "--format", "patch", "--config", str(config)])
    assert '-    model="chat",' in patch.output and '+    model="cheap",' in patch.output
