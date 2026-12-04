from __future__ import annotations

import json
import sys
import types
from pathlib import Path

import pytest
from click.testing import CliRunner

from modelsure.audit.cli import audit, migrate

from .conftest import traffic, write_tree

TRIAGE = "You sort support tickets into billing, bug or other."
SUMMARY = "You summarise a support conversation in two sentences."


@pytest.fixture
def runner() -> CliRunner:
    return CliRunner()


@pytest.fixture
def traces(tmp_path: Path) -> Path:
    rows = [("openai/gpt-4.1-mini-2025-04-14", TRIAGE, 1200, 40)] * 200
    rows += [("gpt-4.1-mini", SUMMARY, 3000, 120)] * 20
    rows += [("claude-sonnet-5-5", TRIAGE, 1100, 30)] * 30
    return traffic(tmp_path / "traces.jsonl", rows)


def test_audit_prints_the_table_and_the_next_command(runner: CliRunner, project: Path) -> None:
    result = runner.invoke(audit, [str(project)])
    assert result.exit_code == 0, result.output
    assert "gemini-3.6-flash" in result.stdout
    assert "retires on Vertex AI" in result.stdout
    assert "uvx modelsure migrate --from" in result.stdout
    assert "bundled with this version" in result.stderr


def test_audit_json_is_one_documented_object(runner: CliRunner, project: Path) -> None:
    result = runner.invoke(audit, [str(project), "--json", "--offline"])
    assert result.exit_code == 0
    doc = json.loads(result.stdout)
    assert set(doc) == {
        "schema",
        "feed_as_of",
        "offline",
        "files_scanned",
        "findings",
        "also_found",
        "not_in_feed",
        "next_command",
    }
    assert doc["schema"] == "modelsure.audit/v1"
    assert {f["event"] for f in doc["findings"]} <= {"retires", "retired", "price_change"}
    assert result.stderr == ""


def test_fail_within_days_exits_2_when_something_is_due(runner: CliRunner, project: Path) -> None:
    result = runner.invoke(audit, [str(project), "--fail-within-days", "36500"])
    assert result.exit_code == 2
    assert "within 36500 days" in result.stdout


def test_fail_within_days_exits_0_when_nothing_is_due(runner: CliRunner, tmp_path: Path) -> None:
    write_tree(tmp_path, {"app.py": 'MODEL = "gpt-6-luna"\n'})
    result = runner.invoke(audit, [str(tmp_path), "--fail-within-days", "45"])
    assert result.exit_code == 0


def test_a_missing_path_exits_1_with_advice(runner: CliRunner, tmp_path: Path) -> None:
    result = runner.invoke(audit, [str(tmp_path / "nope")])
    assert result.exit_code == 1
    assert "does not exist. Run this from your repository, or pass its path." in result.stderr


def test_a_bad_flag_exits_1_so_ci_never_mistakes_it_for_a_finding(runner: CliRunner) -> None:
    assert runner.invoke(audit, ["--fail-within-days", "soon"]).exit_code == 1


def test_env_reads_only_model_variables(runner: CliRunner, tmp_path: Path) -> None:
    env = {"OPENAI_MODEL": "gpt-4o-mini-2024-07-18", "OPENAI_API_KEY": "gpt-4o-2024-08-06"}
    result = runner.invoke(audit, [str(tmp_path), "--env", "--json"], env=env)
    files = {(f["file"], f["model"]) for f in json.loads(result.stdout)["findings"]}
    assert files == {("env:OPENAI_MODEL", "gpt-4o-mini-2024-07-18")}


def test_migrate_plans_asks_and_stops_on_no(
    runner: CliRunner, traces: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("modelsure.audit.cli._interactive", lambda: True)
    result = runner.invoke(
        migrate, ["--from", "gpt-4.1-mini-2025-04-14", "--input", str(traces)], input="n\n"
    )
    assert result.exit_code == 0, result.output
    lines = result.stdout.splitlines()
    assert lines[0] == "Read 250 requests · 2 workloads run gpt-4.1-mini-2025-04-14"
    assert lines[1] == "Benchmarks: 150 and 20 test cases"
    assert lines[2].startswith("Models to compare: gpt-6-luna (named replacement), ")
    assert lines[3].startswith("Estimated cost: about $")
    assert lines[3].endswith("on your keys. Continue? [y/N]: n")
    assert lines[4] == "Stopped. Nothing was run."


def test_migrate_without_a_terminal_needs_yes(runner: CliRunner, traces: Path) -> None:
    result = runner.invoke(migrate, ["--from", "gpt-4.1-mini", "--input", str(traces)])
    assert result.exit_code == 1
    assert "No terminal to confirm; add --yes to go ahead." in result.stderr


def test_migrate_says_plainly_when_no_engine_is_installed(
    runner: CliRunner, traces: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setitem(sys.modules, "modelsure.eval.migration", None)
    result = runner.invoke(migrate, ["--from", "gpt-4.1-mini", "--input", str(traces), "--yes"])
    assert result.exit_code == 1
    assert "can plan a migration but has no evaluation engine to run it yet" in result.stderr


def test_migrate_hands_the_plan_to_the_engine(
    runner: CliRunner, traces: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    received = {}

    def run(plan: object, *, detail: bool, as_json: bool) -> str:
        received.update(plan=plan, detail=detail, as_json=as_json)
        return '{"schema": "modelsure.matrix/v1"}'

    eval_pkg = types.ModuleType("modelsure.eval")
    eval_pkg.__path__ = []
    monkeypatch.setitem(sys.modules, "modelsure.eval", eval_pkg)
    monkeypatch.setitem(sys.modules, "modelsure.eval.migration", types.SimpleNamespace(run=run))
    args = ["--from", "gpt-4.1-mini", "--input", str(traces), "--to", "gpt-6-luna,claude-haiku-5-5"]
    result = runner.invoke(migrate, [*args, "--yes", "--json"])

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout) == {"schema": "modelsure.matrix/v1"}
    assert (
        "Models to compare: gpt-6-luna (your choice), claude-haiku-5-5 (your choice)"
        in result.stderr
    )
    plan = received["plan"]
    assert [len(w.cases) for w in plan.workloads] == [150, 20]  # type: ignore[attr-defined]
    assert received["as_json"] is True


@pytest.mark.parametrize(
    ("args", "message"),
    [
        (["--from", "gpt-4.1-mini"], "Give one of --input FILE or --source KIND."),
        (["--from", "gpt-4.1-mini", "--source", "langfuse"], "Export the requests to a JSONL file"),
        (
            ["--from", "gpt-4o", "--input", "{traces}"],
            "No request in traces.jsonl uses gpt-4o. Models in the file:",
        ),
        (["--from", "gpt-4o", "--input", "missing.jsonl"], "missing.jsonl does not exist."),
    ],
)
def test_migrate_errors_exit_1_and_say_what_to_do(
    runner: CliRunner, traces: Path, args: list[str], message: str
) -> None:
    result = runner.invoke(migrate, [a.replace("{traces}", str(traces)) for a in args])
    assert result.exit_code == 1
    assert message in result.stderr
