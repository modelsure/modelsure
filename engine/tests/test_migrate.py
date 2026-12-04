"""``modelsure migrate --input`` runs end to end through the engine against the fake endpoint."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import yaml
from click.testing import CliRunner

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
