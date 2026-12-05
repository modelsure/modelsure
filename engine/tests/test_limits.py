"""Endpoint rate limits, workload speed limits and benchmarks too small to answer."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import yaml
from click.testing import CliRunner

from fakes import FAKE_PRICES, FakeOpenAI, make_calls, native_batch
from modelsure.cli import main
from modelsure.config import Settings
from modelsure.providers.openai_compat import RateLimit
from modelsure.report import speed_flags


def test_requests_per_minute_are_spaced_out() -> None:
    now = [0.0]
    waits: list[float] = []

    async def sleep(seconds: float) -> None:
        waits.append(seconds)
        now[0] += seconds

    limit = RateLimit(2, None, clock=lambda: now[0], sleep=sleep)

    async def three() -> None:
        for _ in range(3):
            await limit.acquire(10)

    asyncio.run(three())
    assert waits and now[0] >= 60  # the third request waits for the minute to pass


def test_tokens_per_minute_count_too_and_a_big_request_still_goes() -> None:
    now = [0.0]

    async def sleep(seconds: float) -> None:
        now[0] += seconds

    limit = RateLimit(None, 100, clock=lambda: now[0], sleep=sleep)

    async def run() -> None:
        await limit.acquire(500)  # larger than the limit on its own: sent alone, at once
        assert now[0] == 0
        await limit.acquire(50)

    asyncio.run(run())
    assert now[0] >= 60


def test_a_tested_model_over_a_workload_speed_limit_is_flagged() -> None:
    settings = Settings(workloads={"chat": {"latency_slo_total_ms": 1500}})
    flags = speed_flags(settings, "chat", {"total_p95_ms": 2400, "ttft_p95_ms": 300})
    assert flags == ["The slowest 5% of answers take 2.4 s; this workload's limit is 1.5 s."]
    assert speed_flags(settings, "other", {"total_p95_ms": 2400}) == []


def test_a_benchmark_too_small_to_answer_is_not_built(
    tmp_path: Path, fake_openai: FakeOpenAI
) -> None:
    config = tmp_path / "modelsure.yaml"
    config.write_text(
        yaml.safe_dump(
            {
                "endpoints": [{"name": "default", "base_url": fake_openai.base_url}],
                "judge": {"models": [{"model": "fake-judge", "provider": "initech"}]},
                "prices": FAKE_PRICES,
                "ingest": {"body_sample_rate": 1.0},
                "bench": {"min_cases": 50},
            }
        ),
        encoding="utf-8",
    )
    base = ["--config", str(config), "--data-dir", str(tmp_path / "data")]
    traffic = tmp_path / "traffic.jsonl"
    traffic.write_text(
        "\n".join(json.dumps(r) for r in native_batch(make_calls(60))["requests"]),
        encoding="utf-8",
    )
    runner = CliRunner()
    assert runner.invoke(main, [*base, "import", str(traffic)]).exit_code == 0
    built = runner.invoke(main, [*base, "bench", "build", "triage-support-tickets"])
    assert built.exit_code == 1, built.output
    assert "Not built: 'triage-support-tickets' has 20 usable test cases" in built.output
    assert "an answer needs at least 50, so 30 more requests" in built.output
    listed = runner.invoke(main, [*base, "bench", "list"])
    assert "triage-support-tickets-v1" not in listed.output


def test_a_model_too_slow_for_the_workload_is_never_recommended(
    tmp_path: Path, fake_openai: FakeOpenAI
) -> None:
    config = tmp_path / "modelsure.yaml"
    settings: dict[str, object] = {
        "endpoints": [{"name": "default", "base_url": fake_openai.base_url}],
        "judge": {"models": [{"model": "fake-judge", "provider": "initech"}]},
        "prices": FAKE_PRICES,
        "ingest": {"body_sample_rate": 1.0},
    }
    config.write_text(yaml.safe_dump(settings), encoding="utf-8")
    base = ["--config", str(config), "--data-dir", str(tmp_path / "data")]
    traffic = tmp_path / "traffic.jsonl"
    traffic.write_text(
        "\n".join(json.dumps(r) for r in native_batch(make_calls(300))["requests"]),
        encoding="utf-8",
    )
    runner = CliRunner()
    assert runner.invoke(main, [*base, "import", str(traffic)]).exit_code == 0
    runner.invoke(main, [*base, "bench", "build", "triage-support-tickets"])
    ran = runner.invoke(main, [*base, "run", "triage-support-tickets", "--model", "fake-same"])
    assert "Switch. Quality is within" in ran.output, ran.output

    # A speed limit added after the run applies at once: results are worked out when read.
    limited = {**settings, "workloads": {"triage-support-tickets": {"max_total_ms": 0.01}}}
    config.write_text(yaml.safe_dump(limited), encoding="utf-8")
    table = runner.invoke(main, [*base, "results"]).output
    assert "Switch (too slow)" in table
    as_json = json.loads(runner.invoke(main, [*base, "results", "--json"]).output)
    assert as_json[0]["latency"]["exceeds_slo"] is True

    exported = runner.invoke(main, [*base, "export"])
    assert exported.output == (
        "Nothing to change: no tested model is a clear switch for any workload yet.\n"
    )
    refused = runner.invoke(
        main,
        [*base, "sign-off", "triage-support-tickets", "--model", "fake-same",
         "--by", "Head of support", "--note", "Cheaper."],
    )  # fmt: skip
    assert refused.exit_code == 1
    assert "too slow for triage-support-tickets" in refused.output
    assert "this workload's limit is 0 ms" in refused.output

    again = runner.invoke(main, [*base, "run", "triage-support-tickets", "--model", "fake-same"])
    assert "Not recommended: as good on quality, but too slow for this workload." in again.output

    # The app's plans and Home dashboard leave it out too.
    from fastapi.testclient import TestClient

    from modelsure.api.app import create_app
    from modelsure.config import load_settings
    from modelsure.store import Store

    loaded = load_settings(config, env={"MODELSURE_DATA_DIR": str(tmp_path / "data")})
    store = Store.open(loaded)
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("<!doctype html>", encoding="utf-8")
    with TestClient(
        create_app(loaded, store, app_dir=web), base_url="http://localhost:4000",
        client=("127.0.0.1", 50123),
    ) as client:  # fmt: skip
        snapshot = client.get("/api/v1/get-snapshot").json()
        plans = [p["id"] for p in snapshot["cost_projection"]["plans"]]
        assert "cheapest-safe" not in plans
        ranking = snapshot["rankings"][0]
        assert ranking["clean_switch"] is False
        dashboard = client.get("/api/v1/get-dashboard").json()
        assert all(s["kind"] != "better_option" for s in dashboard["workloads"])
        what_if = client.post(
            "/api/v1/export-diff", json={"planId": "all-fake-same", "format": "litellm"}
        ).json()
        assert "not a proven switch for triage-support-tickets (too slow)" in what_if
        recorded = client.post(
            "/api/v1/record-sign-off",
            json={"snapshotId": "current", "planId": "all-fake-same", "note": "x",
                  "format": "litellm"},
        )  # fmt: skip
        assert recorded.status_code == 400 and "too slow" in recorded.json()["error"]
    store.close()
