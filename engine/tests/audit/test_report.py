from __future__ import annotations

import datetime as dt
import re
from pathlib import Path

import click
import pytest

from modelsure.audit.report import AuditReport, build_report
from modelsure.audit.report import render as styled_render
from modelsure.audit.scanner import scan
from modelsure.feed import Feed

from .conftest import TODAY, write_tree


def render(report: AuditReport) -> str:
    return click.unstyle(styled_render(report))


def _rows(report_text: str) -> list[str]:
    return report_text.split("\n\n", 1)[0].splitlines()


def test_each_dated_change_is_a_finding_soonest_first(project: Path, feed: Feed) -> None:
    report = build_report(scan(project, feed), feed, today=TODAY)
    found = [
        (f.hit.written, f.hit.file, f.event_name, f.event.date.isoformat(), f.days_left)
        for f in report.findings
    ]
    assert found == [
        ("o3", "charts/app/values.yaml", "retires", "2026-12-11", 6),
        # vertex_ai/ in the LiteLLM config: the Gemini API's price change does not apply there.
        ("gemini-3.6-flash", "web/src/ai.ts", "price_change", "2027-01-01", 27),
        ("anthropic.claude-opus-4-1-20250805-v1:0", "infra/main.tf", "retires", "2027-01-08", 34),
        ("gpt-4.1-mini-2025-04-14", ".env", "retires", "2027-01-14", 40),
        ("gpt-4o-mini-2024-07-18", "docker-compose.yml", "retires", "2027-01-14", 40),
        ("gpt-4.1-mini-2025-04-14", "services/triage/llm.py", "retires", "2027-01-14", 40),
        ("claude-opus-4-5-20251101", "k8s/deployment.yaml", "retires", "2027-01-22", 48),
        ("gemini-3.6-flash", "litellm_config.yaml", "retires", "2027-01-28", 54),
        ("gemini-3.6-flash", "web/src/ai.ts", "retires", "2027-01-28", 54),
        ("claude-opus-4-5-20251101", "k8s/deployment.yaml", "retires", "2027-02-22", 79),
        ("gpt-4.1-mini-2025-04-14", ".env", "retires", "2027-04-14", 130),
        ("gpt-4o-mini-2024-07-18", "docker-compose.yml", "retires", "2027-04-14", 130),
        ("gpt-4.1-mini-2025-04-14", "services/triage/llm.py", "retires", "2027-04-14", 130),
        ("o3", "charts/app/values.yaml", "retired", "2026-11-19", -16),
    ]
    assert [h.written for h in report.also_found] == ["gpt-6-luna"]


def test_a_dated_version_only_gets_the_events_that_name_it(tmp_path: Path, feed: Feed) -> None:
    write_tree(tmp_path, {"app.py": 'A = "gpt-4o-2024-08-06"\nB = "gpt-4o"\n'})
    report = build_report(scan(tmp_path, feed), feed, today=TODAY)
    by_line = {}
    for f in report.findings:
        by_line.setdefault(f.hit.line, []).append((f.event.date.isoformat(), f.event.where))
    assert by_line[1] == [("2027-01-14", ("provider_api",)), ("2027-04-14", ("azure",))]
    assert by_line[2] == [
        ("2027-01-14", ("azure",)),
        ("2027-01-14", ("provider_api",)),
        ("2027-04-14", ("azure",)),
    ], "plain gpt-4o may be any version, including Azure's 2024-05-13"


def test_code_that_still_names_a_retired_model_is_reported(tmp_path: Path, feed: Feed) -> None:
    write_tree(tmp_path, {"app.py": 'MODEL = "gpt-4o-2024-05-13"\n'})
    report = build_report(scan(tmp_path, feed), feed, today=TODAY)
    [finding] = report.findings
    assert (finding.event_name, finding.days_left, finding.what_happens) == (
        "retired",
        -43,
        "retired",
    )
    assert report.within(0) == [finding]


def test_the_next_command_targets_the_soonest_model_not_yet_retired(
    project: Path, feed: Feed
) -> None:
    report = build_report(scan(project, feed), feed, today=TODAY)
    assert report.next_command == "modelsure migrate --from o3 --input traces.jsonl"


def test_json_has_the_documented_shape(project: Path, feed: Feed) -> None:
    doc = build_report(scan(project, feed), feed, today=TODAY).to_json()
    assert doc["schema"] == "modelsure.audit/v1"
    assert doc["feed_as_of"] == "2026-12-04"
    assert doc["offline"] is True
    finding = next(f for f in doc["findings"] if f["file"] == "services/triage/llm.py")
    assert finding == {
        "model": "gpt-4.1-mini-2025-04-14",
        "model_id": "gpt-4.1-mini",
        "provider": "openai",
        "file": "services/triage/llm.py",
        "line": 2,
        "event": "retires",
        "on": "2027-01-14",
        "days_left": 40,
        "where": ["provider_api"],
        "host": None,
        "replacements": ["gpt-6-luna"],
        "replacement_families": ["gpt-6"],
        "price": None,
        "source_url": "https://developers.openai.com/api/docs/deprecations",
    }
    price = next(f for f in doc["findings"] if f["event"] == "price_change")["price"]
    assert price == {
        "from_input_per_m": 0.75,
        "from_output_per_m": 3.75,
        "to_input_per_m": 1.5,
        "to_output_per_m": 7.5,
    }


def test_the_table_is_aligned_and_ends_with_the_next_command(project: Path, feed: Feed) -> None:
    text = render(build_report(scan(project, feed), feed, today=TODAY))
    rows = _rows(text)
    header = rows[0]
    assert header.split() == [
        "model",
        "where",
        "what",
        "happens",
        "when",
        "days",
        "left",
        "try",
        "instead",
    ]
    for column in ("where", "what happens", "when"):
        start = header.index(column)
        assert all(row[start - 2 : start] == "  " and row[start] != " " for row in rows[1:])
    row = r"^gemini-3\.6-flash +web/src/ai\.ts:1 +price changes +2027-01-01 +27  gemini-4-hy"
    assert re.search(row, text, re.M)
    assert "retires on Vertex AI" in text
    assert text.endswith(
        "Test replacements on your own traffic:\n  modelsure migrate --from o3 --input traces.jsonl"
    )


def test_nothing_scheduled_says_so_in_one_line(tmp_path: Path, feed: Feed) -> None:
    write_tree(tmp_path, {"app.py": 'MODEL = "gpt-6-luna"\n'})
    text = render(build_report(scan(tmp_path, feed), feed, today=TODAY))
    assert text == (
        "Also found, nothing scheduled: gpt-6-luna\n\n"
        "Nothing you use retires or changes price. "
        "Checked 1 file against the model feed of 2026-12-04."
    )


def test_an_empty_folder(tmp_path: Path, feed: Feed) -> None:
    text = render(build_report(scan(tmp_path, feed), feed, today=dt.date(2026, 12, 5)))
    assert (
        text == "No known model ids found in 0 files. Checked against the model feed of 2026-12-04."
    )


def test_the_hint_runs_modelsure_the_way_it_was_started(monkeypatch: pytest.MonkeyPatch) -> None:
    from modelsure.audit import report as report_module

    monkeypatch.setattr(report_module.sys, "prefix", "/home/me/project/.venv")
    assert report_module.program() == "modelsure"
    monkeypatch.setattr(report_module.sys, "prefix", "/home/me/.cache/uv/archive-v0/AbC123")
    assert report_module.program() == "uvx modelsure"
