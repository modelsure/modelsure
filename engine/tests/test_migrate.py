"""``modelsure migrate --input`` runs end to end through the engine against the fake endpoint."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import yaml
from click.testing import CliRunner, Result

from fakes import FAKE_PRICES, FakeOpenAI, make_calls, native_batch
from modelsure.cli import main


@pytest.fixture
def traffic_file(tmp_path: Path) -> Path:
    path = tmp_path / "traffic.jsonl"
    requests = native_batch(make_calls(300))["requests"]
    path.write_text("\n".join(json.dumps(r) for r in requests) + "\n", encoding="utf-8")
    return path


@pytest.fixture
def configured(tmp_path: Path, fake_openai: FakeOpenAI, monkeypatch: pytest.MonkeyPatch) -> Path:
    config = tmp_path / "modelsure.yaml"
    config.write_text(
        yaml.safe_dump(
            {
                "endpoints": [{"name": "default", "base_url": fake_openai.base_url}],
                "judge": {"models": [{"model": "fake-judge", "provider": "initech"}]},
                "prices": FAKE_PRICES,
                "bench": {"noise_floor_cases": 0},
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("MODELSURE_CONFIG", str(config))
    monkeypatch.setenv("MODELSURE_DATA_DIR", str(tmp_path / "data"))
    return config


def test_migrate_prints_the_comparison_table(configured: Path, traffic_file: Path) -> None:
    result = CliRunner().invoke(
        main,
        [
            "migrate",
            "--from",
            "fake-base",
            "--input",
            str(traffic_file),
            "--to",
            "fake-same,fake-worse",
            "--yes",
        ],
    )
    assert result.exit_code == 0, result.output
    assert "Quality vs current" in result.output
    lines = [
        line for line in result.output.splitlines() if "fake-" in line and "points" not in line
    ]
    answers = {
        (line.split()[0], line.split()[1]): line
        for line in lines
        if line.split()[1].startswith("fake-")
    }
    triage = next(w for w, _ in answers if w.startswith("triage") or "tickets" in w)
    assert "Switch" in answers[(triage, "fake-same")]
    assert "Don't switch" in answers[(triage, "fake-worse")]


def test_migrate_json_follows_the_matrix_schema(configured: Path, traffic_file: Path) -> None:
    result = CliRunner().invoke(
        main,
        [
            "migrate",
            "--from",
            "fake-base",
            "--input",
            str(traffic_file),
            "--to",
            "fake-same",
            "--yes",
            "--json",
        ],
    )
    assert result.exit_code == 0, result.output
    payload = json.loads(result.stdout)
    assert payload["schema"] == "modelsure.matrix/v1"
    assert len(payload["benches"]) == 3
    assert {run["verdict"] for run in payload["runs"]} == {"switch"}


def _migrate(*args: str) -> Result:
    return CliRunner().invoke(main, list(args), catch_exceptions=False)


def test_migrate_uses_the_data_folder_and_settings_given_on_the_command_line(
    configured: Path, traffic_file: Path, tmp_path: Path
) -> None:
    elsewhere = tmp_path / "elsewhere"
    result = _migrate(
        "--config", str(configured), "--data-dir", str(elsewhere),
        "migrate", "--from", "fake-base", "--input", str(traffic_file), "--to", "fake-same",
        "--yes",
    )  # fmt: skip
    assert result.exit_code == 0, result.output
    assert any(elsewhere.iterdir())
    assert not (tmp_path / "data").exists()


def test_migrate_calls_a_model_on_the_endpoint_named_after_the_at_sign(
    configured: Path, traffic_file: Path
) -> None:
    result = _migrate(
        "migrate", "--from", "fake-base", "--input", str(traffic_file),
        "--to", "fake-same@default,fake-worse@nowhere", "--yes",
    )  # fmt: skip
    assert result.exit_code == 0, result.output
    assert "fake-worse@nowhere: not tested." in result.output
    assert "No endpoint named 'nowhere'. Configured endpoints: default." in result.output
    assert "Switch" in result.output


def test_migrate_tests_a_model_with_no_price_and_says_the_cost_is_unknown(
    configured: Path, traffic_file: Path
) -> None:
    config = yaml.safe_load(configured.read_text(encoding="utf-8"))
    del config["prices"]["fake-same"]
    configured.write_text(yaml.safe_dump(config), encoding="utf-8")
    result = _migrate(
        "migrate", "--from", "fake-base", "--input", str(traffic_file), "--to", "fake-same", "--yes"
    )
    assert result.exit_code == 0, result.output
    assert "Estimated cost: unknown" in result.output
    assert "Cost will show as unknown" in result.output
    assert "Switch" in result.output


def test_migrate_price_flag_prices_a_model_for_the_estimate(
    configured: Path, traffic_file: Path
) -> None:
    config = yaml.safe_load(configured.read_text(encoding="utf-8"))
    del config["prices"]["fake-same"]
    configured.write_text(yaml.safe_dump(config), encoding="utf-8")
    result = _migrate(
        "migrate", "--from", "fake-base", "--input", str(traffic_file), "--to", "fake-same",
        "--price", "fake-same=0.5/2", "--yes",
    )  # fmt: skip
    assert result.exit_code == 0, result.output
    assert "Estimated cost: about $" in result.output
    assert "Cost will show as unknown" not in result.output


def test_migrate_rejects_a_badly_written_price(configured: Path, traffic_file: Path) -> None:
    result = CliRunner().invoke(
        main,
        ["migrate", "--from", "fake-base", "--input", str(traffic_file), "--price", "fake-same=2"],
    )
    assert result.exit_code == 1
    assert "write MODEL=INPUT/OUTPUT" in result.output


def test_migrate_exits_1_when_no_comparison_finished(configured: Path, traffic_file: Path) -> None:
    result = CliRunner().invoke(
        main,
        [
            "migrate", "--from", "fake-base", "--input", str(traffic_file),
            "--to", "fake-missing", "--price", "fake-missing=1/1", "--yes",
        ],
    )  # fmt: skip
    assert result.exit_code == 1, result.output
    assert "No comparison finished" in result.output
    assert "fake-missing on " in result.output


def test_migrate_without_input_needs_stored_traffic(configured: Path) -> None:
    result = CliRunner().invoke(main, ["migrate", "--from", "fake-base", "--to", "fake-same"])
    assert result.exit_code == 1
    assert "No stored traffic uses fake-base (workloads stored: none yet)." in result.output
    assert "modelsure import FILE" in result.output


def test_migrate_without_input_uses_stored_traffic_and_the_current_benchmark(
    configured: Path, traffic_file: Path
) -> None:
    assert _migrate("import", str(traffic_file)).exit_code == 0
    assert _migrate("bench", "build", "triage-support-tickets").exit_code == 0
    result = _migrate("migrate", "--from", "fake-base", "--to", "fake-same", "--yes")
    assert result.exit_code == 0, result.output
    assert (
        "No --input given, so this uses the traffic already stored: 300 requests · 3 workloads "
        "run fake-base" in result.output
    )
    assert "triage-support-tickets: uses its current benchmark triage-support-tickets-v1" in (
        result.output
    )
    assert "a first benchmark will be built" in result.output
    listed = _migrate("bench", "list", "triage-support-tickets").output
    assert "triage-support-tickets-v2" not in listed


def test_migrate_says_when_a_file_replaces_the_current_benchmark(
    configured: Path, traffic_file: Path
) -> None:
    assert _migrate("import", str(traffic_file)).exit_code == 0
    assert _migrate("bench", "build", "triage-support-tickets").exit_code == 0
    result = _migrate(
        "migrate", "--from", "fake-base", "--input", str(traffic_file), "--to", "fake-same",
        "--yes",
    )  # fmt: skip
    assert result.exit_code == 0, result.output
    assert (
        "triage-support-tickets: built triage-support-tickets-v2, which replaces "
        "triage-support-tickets-v1 as its current benchmark." in result.output
    )
