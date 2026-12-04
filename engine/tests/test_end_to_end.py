"""The whole pipeline: traffic in over three formats, then workloads, a benchmark and verdicts."""

from __future__ import annotations

import asyncio

import pytest
from fastapi.testclient import TestClient

from fakes import FakeOpenAI, litellm_batch, make_calls, native_batch, otlp_batch
from modelsure.actions import add_contender, request_benchmark, request_discovery, request_run
from modelsure.config import Settings
from modelsure.contract import run_to_contract
from modelsure.ingest import create_ingest_app
from modelsure.providers import PriceCatalogue
from modelsure.store import DEFAULT_ORG, Row, Store
from modelsure.worker import Budget, JobQueue, Worker, save_budget


def drain(store: Store, settings: Settings) -> None:
    asyncio.run(Worker(store, settings).run_until_idle())


def compare(store: Store, settings: Settings, bench_id: str, model: str, **options: object) -> Row:
    catalogue = PriceCatalogue(settings.prices, use_feed=False)
    contender = add_contender(store, settings, catalogue, DEFAULT_ORG, model, provider="globex")
    run_id, _ = request_run(store, DEFAULT_ORG, bench_id, contender["id"], **options)  # type: ignore[arg-type]
    drain(store, settings)
    run = store.get_run(DEFAULT_ORG, run_id)
    assert run is not None
    return run


@pytest.fixture
def ingested(store: Store, settings: Settings) -> Store:
    """420 requests: 140 each over the native, OTLP and LiteLLM endpoints."""
    calls = make_calls(420)
    key, _ = store.create_ingest_key(DEFAULT_ORG, "e2e")
    headers = {"Authorization": f"Bearer {key}"}
    with TestClient(create_ingest_app(settings, store)) as client:
        assert client.get("/ingest/v1/ping", headers=headers).json()["ok"] is True
        native = client.post("/ingest/v1/requests", json=native_batch(calls[0::3]), headers=headers)
        traces = client.post("/ingest/v1/traces", json=otlp_batch(calls[1::3]), headers=headers)
        litellm = client.post(
            "/ingest/v1/litellm", json=litellm_batch(calls[2::3]), headers=headers
        )
    assert native.json()["accepted"] == 140
    assert traces.status_code == 200 and "partialSuccess" not in traces.json()
    assert traces.json()["modelsure"]["accepted"] == 140
    assert litellm.json()["accepted"] == 140
    request_discovery(store, DEFAULT_ORG)
    drain(store, settings)
    return store


def test_traffic_becomes_three_workloads(ingested: Store) -> None:
    workloads = {w["id"]: w for w in ingested.list_workloads(DEFAULT_ORG)}
    assert len(workloads) == 3
    assert all(w["request_count"] == 140 for w in workloads.values())
    assert {w["task_type"] for w in workloads.values()} == {"agent-step", "extraction", "chat"}
    assert all(w["baseline_model"] == "fake-base" for w in workloads.values())
    assert ingested.count_requests(DEFAULT_ORG) == {"requests": 420, "bodies": 420}


def test_equivalent_model_switches_and_degraded_model_does_not(
    ingested: Store, settings: Settings, fake_openai: FakeOpenAI
) -> None:
    triage = next(w for w in ingested.list_workloads(DEFAULT_ORG) if w["task_type"] == "extraction")
    job_id = request_benchmark(ingested, DEFAULT_ORG, triage["id"])
    drain(ingested, settings)
    job = JobQueue(ingested).get(job_id)
    assert job is not None and job["state"] == "done", job
    bench = ingested.get_benchmark(DEFAULT_ORG, job["result"]["bench_id"])
    assert bench is not None and bench["case_count"] == 140

    same = compare(ingested, settings, bench["id"], "fake-same", early_stop=False)
    assert same["state"] == "done", same["error"]
    result = same["result"]
    assert result["verdict"] == "switch"
    assert result["outcomes"] == "0" * 140
    assert result["ci_low"] >= -5
    assert result["cost_delta_pct"] == pytest.approx(-50.0, abs=0.5)
    assert result["token_ratio_vs_baseline"] == 1.0
    latency = result["latency"]
    assert latency["ttft_p50_ms"] is not None and latency["total_p95_ms"] > 0
    assert latency["delta_total_p95_ms"] is not None
    assert result["judge_tier"] == "third_family"
    noise = ingested.get_benchmark(DEFAULT_ORG, bench["id"])["noise_floor"]  # type: ignore[index]
    assert noise["cases"] == 10 and noise["disagreement_pct"] == 0.0

    worse = compare(ingested, settings, bench["id"], "fake-worse", early_stop=False)
    assert worse["state"] == "done", worse["error"]
    result = worse["result"]
    assert result["verdict"] == "dont_switch"
    assert result["check_breakdown"]["failed_checks"]["json_fields"] > 30
    assert result["ci_high"] < -5
    assert result["cost_delta_pct"] < -70

    as_contract = run_to_contract(worse)
    assert as_contract["verdict"] == "dont_switch"
    assert set(as_contract["latency"]) >= {"ttft_p95_ms", "total_p95_ms", "delta_total_p95_ms"}


def test_judge_decides_when_answers_differ(ingested: Store, settings: Settings) -> None:
    chat = next(w for w in ingested.list_workloads(DEFAULT_ORG) if w["task_type"] == "chat")
    request_benchmark(ingested, DEFAULT_ORG, chat["id"])
    drain(ingested, settings)
    bench_id = ingested.get_workload(DEFAULT_ORG, chat["id"])["current_bench_id"]  # type: ignore[index]
    run = compare(ingested, settings, bench_id, "fake-worse", early_stop=False)
    breakdown = run["result"]["check_breakdown"]
    assert breakdown["judged_worse"] > 30
    assert run["result"]["judge"]["judged_cases"] == breakdown["judged_worse"]
    assert run["result"]["verdict"] == "dont_switch"


def test_early_stop_ends_a_clear_run_sooner(ingested: Store, settings: Settings) -> None:
    triage = next(w for w in ingested.list_workloads(DEFAULT_ORG) if w["task_type"] == "extraction")
    request_benchmark(ingested, DEFAULT_ORG, triage["id"])
    drain(ingested, settings)
    bench_id = ingested.get_workload(DEFAULT_ORG, triage["id"])["current_bench_id"]  # type: ignore[index]
    run = compare(ingested, settings, bench_id, "fake-broken")
    assert run["result"]["verdict"] == "dont_switch"
    assert run["result"]["stopped_early"] is True
    assert run["result"]["n"] < 140


def test_zero_budget_holds_the_run(
    ingested: Store, settings: Settings, fake_openai: FakeOpenAI
) -> None:
    agent = next(w for w in ingested.list_workloads(DEFAULT_ORG) if w["task_type"] == "agent-step")
    request_benchmark(ingested, DEFAULT_ORG, agent["id"])
    drain(ingested, settings)
    bench_id = ingested.get_workload(DEFAULT_ORG, agent["id"])["current_bench_id"]  # type: ignore[index]
    save_budget(ingested, DEFAULT_ORG, Budget(monthly_usd=0.0, max_run_usd=25.0, early_stop=True))
    before = fake_openai.calls.get("fake-same", 0)

    run = compare(ingested, settings, bench_id, "fake-same")

    assert run["state"] == "held"
    assert run["held_reason"] == "budget_reached"
    assert "budget is $0" in run["error"]
    assert fake_openai.calls.get("fake-same", 0) == before
    actions = [entry["action"] for entry in ingested.list_audit(DEFAULT_ORG)]
    assert "run.held" in actions
