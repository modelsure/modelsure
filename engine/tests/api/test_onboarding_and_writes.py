"""First-run setup through the API as the app drives it, then every write the app can make."""

from __future__ import annotations

from typing import Any

from fastapi.testclient import TestClient

from modelsure.config import Settings
from modelsure.store import Store

from .conftest import drain, jsonl
from .contract import assert_shape
from .test_end_to_end import api, send


def refused(client: TestClient, name: str, body: dict[str, Any], status: int = 400) -> str:
    response = client.post(f"/api/v1/{name}", json=body)
    assert response.status_code == status, response.text
    error = response.json()["error"]
    assert isinstance(error, str) and error.endswith("."), error
    return error


def onboard(client: TestClient, store: Store, settings: Settings) -> dict[str, Any]:
    """Walk the self-hosted setup to the first results; returns the last OnboardingState."""
    state = api(client, "get-onboarding")
    assert_shape("OnboardingState", state)
    assert state["step"] == "connect" and state["workloads_found"] == []

    imported = client.post("/api/v1/import-traffic", params={"name": "a.jsonl"}, content=jsonl())
    assert imported.status_code == 200, imported.text
    send(client, "save-onboarding", {"via": "file"})
    send(client, "save-onboarding", {"step": "workloads", "via": "file"})
    drain(store, settings)
    state = api(client, "get-onboarding")
    assert state["connect"]["via"] == "file"
    assert len(state["workloads_found"]) == 3

    send(client, "save-onboarding", {"step": "models"})
    state = send(client, "save-onboarding", {"step": "budget", "chosen_model_ids": ["fake-same"]})
    assert state["step"] == "budget"
    # Benchmarks build in the background; the estimate is 0 until they are ready.
    drain(store, settings)
    state = api(client, "get-onboarding")
    assert state["first_run"]["estimate"]["usd"] > 0

    state = send(
        client, "save-onboarding", {"step": "results", "monthlyUsd": 100, "sampleRate": 0.05}
    )
    assert len(state["first_run"]["run_ids"]) == 3
    drain(store, settings)
    runs = api(client, "list-runs", ids=",".join(state["first_run"]["run_ids"]))
    assert {r["state"] for r in runs} == {"done"}
    assert {r["verdict"] for r in runs} == {"switch"}
    return state


def test_first_run_setup(client: TestClient, store: Store, settings: Settings) -> None:
    onboard(client, store, settings)
    assert api(client, "get-budget")["monthly_usd"] == 100
    assert api(client, "get-capture")["default_sample_rate"] == 0.05
    dashboard = api(client, "get-dashboard")
    assert_shape("Dashboard", dashboard)

    send(client, "save-onboarding", {"step": "done"})
    assert api(client, "get-onboarding") is None
    assert "Setup is already finished" in refused(client, "save-onboarding", {"step": "models"})


def test_setup_answers_are_checked(client: TestClient) -> None:
    assert "Choose how" in refused(client, "save-onboarding", {"via": "carrier pigeon"})
    assert "at least one" in refused(client, "save-onboarding", {"chosen_model_ids": []})
    assert "monthly amount" in refused(client, "save-onboarding", {"monthlyUsd": -5})
    assert "sampling rate" in refused(client, "save-onboarding", {"sampleRate": 3})
    assert "Unknown setup step" in refused(client, "save-onboarding", {"step": "launch"})


def test_every_write(client: TestClient, store: Store, settings: Settings) -> None:
    onboard(client, store, settings)
    workload = api(client, "get-workloads")[0]
    bench_id = workload["current_bench_id"]

    prefs = send(client, "save-preferences", {"detail": "detailed"})
    assert prefs == {"detail": "detailed"} == api(client, "get-preferences")

    capture = api(client, "get-capture")
    capture["retention_days"] = 14
    saved = send(client, "save-capture", capture)
    assert_shape("CaptureSettings", saved)
    assert saved["retention_days"] == 14
    assert "retention" in refused(client, "save-capture", {**capture, "retention_days": -1})

    budget = api(client, "get-budget")
    saved_budget = send(
        client,
        "save-budget",
        {
            "monthly_usd": 250,
            "allocation": budget["allocation"],
            "early_stop": True,
            "workloads": [],
        },
    )
    assert_shape("EvalBudget", saved_budget)
    assert saved_budget["monthly_usd"] == 250

    rubric = send(
        client,
        "save-rubric",
        {
            "workload_id": workload["id"],
            "guidance": "Judge the answer, not the wording.",
            "criteria": [{"id": "facts", "question": "Keeps every fact?", "from_check_id": None}],
            "double_review_share": 0.1,
        },
    )
    assert_shape("Rubric", rubric)
    assert rubric["version"] == 1
    assert "double-review" in refused(client, "save-rubric", {**rubric, "double_review_share": 2})

    cases = api(client, "list-cases", benchId=bench_id, contenderId="fake-same", filter="all")
    case_id = cases[0]["id"]
    before = api(client, "get-label-state", benchId=bench_id, contenderId="fake-same")
    labelled = send(
        client,
        "submit-label",
        {"benchId": bench_id, "contenderId": "fake-same", "caseId": case_id, "human": "tie"},
    )
    assert labelled["done"] == before["done"] + 1
    undone = send(client, "undo-label", {"benchId": bench_id, "contenderId": "fake-same"})
    assert undone["done"] == before["done"]

    assignment = send(
        client,
        "assign",
        {
            "benchId": bench_id,
            "contenderId": "fake-same",
            "reviewer": "admin",
            "cases": 5,
            "dueOn": None,
        },
    )
    assert_shape("ReviewAssignment", assignment)
    assert len(assignment["case_ids"]) == 5
    assert [a["id"] for a in api(client, "list-assignments")] == [assignment["id"]]

    curated = send(
        client,
        "curate",
        {"bench_id": bench_id, "case_id": case_id, "action": "remove", "note": "Duplicate."},
    )
    assert_shape("CurationAction", curated)
    assert "Write a note" in refused(
        client,
        "curate",
        {"bench_id": bench_id, "case_id": case_id, "action": "remove", "note": " "},
    )

    send(client, "accept-bench", {"workloadId": workload["id"], "benchId": bench_id})
    key = send(client, "create-ingest-key", {})
    assert key["key"].endswith(key["last4"])

    assert "sign-in" in refused(client, "invite", {"email": "x@example.com"})
    assert "Cloud" in refused(client, "create-org", {"name": "Other"})
    assert "model id" in refused(client, "add-contender", {"modelId": " "})

    actions = {a["action"] for a in api(client, "get-activity")}
    assert {"source.imported", "bench.built", "run.finished"} <= actions


def test_cloud_terms_are_saved_with_the_budget_and_kept_by_later_saves(
    client: TestClient,
) -> None:
    send(
        client,
        "save-budget",
        {
            "monthly_usd": 500,
            "allocation": "share_of_spend",
            "cloud_commits": ["gcp_cud"],
            "provider_discounts_pct": {"vertex": 10},
        },
    )
    send(client, "save-budget", {"monthly_usd": 600, "allocation": "share_of_spend"})
    client.post(
        "/api/v1/import-traffic",
        params={"name": "traffic.jsonl"},
        content=jsonl(),
        headers={"content-type": "application/x-ndjson"},
    )
    projection = api(client, "get-snapshot")["cost_projection"]
    assert projection["cloud_commits"] == ["gcp_cud"]
    bad = client.post(
        "/api/v1/save-budget",
        json={"monthly_usd": 600, "cloud_commits": ["moon_credits"]},
    )
    assert bad.status_code == 400
    assert "Cloud terms not saved" in bad.json()["error"]


def test_the_session_names_the_ingest_port_sdks_and_collectors_use(client: TestClient) -> None:
    # The app is open on port 4000; traffic goes to the OpenTelemetry port, 4318.
    deployment = api(client, "get-session")["deployment"]
    assert deployment["app_url"] == "http://localhost:4000"
    assert deployment["ingest_url"] == "http://localhost:4318/ingest/v1/traces"
