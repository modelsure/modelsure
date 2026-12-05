"""A first real user, through the API only: import a file, find workloads, add two models, build a
benchmark, run, and read the answers the app will show."""

from __future__ import annotations

from typing import Any

import yaml
from fastapi.testclient import TestClient

from modelsure.config import Settings
from modelsure.store import Store

from .conftest import drain, jsonl
from .contract import assert_shape


def api(client: TestClient, name: str, **query: Any) -> Any:
    response = client.get(f"/api/v1/{name}", params=query)
    assert response.status_code == 200, response.text
    return response.json()


def send(client: TestClient, name: str, body: dict[str, Any] | None = None) -> Any:
    response = client.post(f"/api/v1/{name}", json=body or {})
    assert response.status_code == 200, response.text
    return response.json()


def test_import_compare_and_decide(client: TestClient, store: Store, settings: Settings) -> None:
    imported = client.post(
        "/api/v1/import-traffic",
        params={"name": "traffic.jsonl"},
        content=jsonl(),
        headers={"content-type": "application/x-ndjson"},
    )
    assert imported.status_code == 200, imported.text
    assert imported.json()["accepted"] == 420
    drain(store, settings)

    sources = api(client, "get-sources")
    assert_shape("Source[]", sources)
    assert [(s["kind"], s["status"], s["records_ingested"]) for s in sources] == [
        ("file", "imported", 420)
    ]
    workloads = api(client, "get-workloads")
    assert_shape("Workload[]", workloads)
    assert len(workloads) == 3
    assert all(w["baseline_contender_id"] == "fake-base" for w in workloads)
    assert all(w["monthly_cost_usd"] > 0 for w in workloads)
    triage = next(w for w in workloads if w["task_type"] == "extraction")

    for model in ("fake-same", "fake-worse"):
        added = send(client, "add-contender", {"modelId": model})
        assert_shape("Contender", added)
        assert added["role"] == "contender"

    job = send(client, "build-bench", {"workloadId": triage["id"]})
    drain(store, settings)
    built = api(client, "get-job", jobId=job["jobId"])
    assert built["state"] == "done", built
    bench_id = built["result"]["bench_id"]
    bench = api(client, "get-bench", benchId=bench_id)
    assert_shape("Bench", bench)
    assert bench["case_count"] == 140

    estimate = api(client, "estimate-run", benchIds=bench_id, contenderIds="fake-same,fake-worse")
    assert_shape("RunEstimate", estimate)
    assert estimate["calls"] > 0 and estimate["usd"] > 0

    started = send(
        client, "start-run", {"benchIds": [bench_id], "contenderIds": ["fake-same", "fake-worse"]}
    )
    assert [r["state"] for r in started["runs"]] == ["queued", "queued"]
    drain(store, settings)
    runs = api(client, "list-runs", ids=",".join(r["id"] for r in started["runs"]))
    assert {r["contender_id"]: (r["state"], r["verdict"]) for r in runs} == {
        "fake-same": ("done", "switch"),
        "fake-worse": ("done", "dont_switch"),
    }

    snapshot = api(client, "get-snapshot")
    assert_shape("Snapshot", snapshot)
    verdicts = {r["contender_id"]: r["verdict"] for r in snapshot["runs"]}
    assert verdicts == {"fake-same": "switch", "fake-worse": "dont_switch"}
    (ranking,) = snapshot["rankings"]
    assert ranking["workload_id"] == triage["id"]
    assert ranking["best_contender_id"] == "fake-same" and ranking["clean_switch"] is True
    plans = {p["id"]: p for p in snapshot["cost_projection"]["plans"]}
    assert plans["cheapest-safe"]["workloads_moved"] == [triage["id"]]
    assert plans["cheapest-safe"]["savings_usd"] > 0

    worse_cases = api(
        client, "list-cases", benchId=bench_id, contenderId="fake-worse", filter="worse"
    )
    assert_shape("Case[]", worse_cases)
    assert worse_cases and worse_cases[0]["contenders"]["fake-worse"]["outcome"] in (
        "check_fail", "worse", "rule_fail",
    )  # fmt: skip
    assert_shape("Case", api(client, "get-case", caseId=worse_cases[0]["id"]))

    dashboard = api(client, "get-dashboard")
    assert_shape("Dashboard", dashboard)
    status = next(s for s in dashboard["workloads"] if s["workload_id"] == triage["id"])
    assert (status["kind"], status["model_id"], status["model_verdict"]) == (
        "better_option", "fake-same", "switch",
    )  # fmt: skip

    diff = send(client, "export-diff", {"planId": "cheapest-safe", "format": "litellm"})
    assert "# was fake-base" in diff and "      model: openai/fake-same" in diff
    # The block is a model_list LiteLLM accepts: one entry per name, every model with its prefix.
    block = yaml.safe_load(diff)["model_list"]
    names = [entry["model_name"] for entry in block]
    assert len(names) == len(set(names))
    assert all("/" in entry["litellm_params"]["model"] for entry in block)
    sign_off = send(
        client,
        "record-sign-off",
        {
            "snapshotId": "current",
            "planId": "cheapest-safe",
            "note": "Cheaper, same answers.",
            "format": "litellm",
            "approver": "Head of support",
        },
    )
    assert_shape("SignOff", sign_off)
    assert sign_off["approver"] == "Head of support"
    assert sign_off["moves"][0]["to_contender_id"] == "fake-same"
    assert [s["id"] for s in api(client, "list-sign-offs")] == [sign_off["id"]]
    after = api(client, "get-dashboard")
    assert (
        next(s for s in after["workloads"] if s["workload_id"] == triage["id"])["kind"] == "decided"
    )
    actions = [a["action"] for a in api(client, "get-activity")]
    assert {"source.imported", "bench.built", "run.finished", "signoff.recorded"} <= set(actions)


def test_unproven_plan_cannot_be_signed_off(
    client: TestClient, store: Store, settings: Settings
) -> None:
    client.post(
        "/api/v1/import-traffic", content=jsonl(), headers={"content-type": "application/x-ndjson"}
    )
    drain(store, settings)
    triage = next(w for w in api(client, "get-workloads") if w["task_type"] == "extraction")
    send(client, "add-contender", {"modelId": "fake-worse"})
    job = send(client, "build-bench", {"workloadId": triage["id"]})
    drain(store, settings)
    bench_id = api(client, "get-job", jobId=job["jobId"])["result"]["bench_id"]
    send(client, "start-run", {"benchIds": [bench_id], "contenderIds": ["fake-worse"]})
    drain(store, settings)

    response = client.post(
        "/api/v1/record-sign-off",
        json={
            "snapshotId": "current",
            "planId": "all-fake-worse",
            "note": "Try it",
            "format": "patch",
        },
    )
    assert response.status_code == 400
    assert "Only proven switches" in response.json()["error"]
