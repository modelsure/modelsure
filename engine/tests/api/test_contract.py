"""Every read the app makes answers in the shape ``fixtures/types.ts`` gives it: on a brand-new
install with no data, and once traffic, a benchmark and results exist."""

from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient

from modelsure.config import Settings
from modelsure.store import Store

from .conftest import drain, jsonl
from .contract import assert_shape

# (route, query, contract type; "?" allows null)
READS: list[tuple[str, dict[str, str], str]] = [
    ("capabilities", {}, "Capabilities"),
    ("get-overview", {}, "_Overview"),
    ("get-sources", {}, "Source[]"),
    ("get-workloads", {}, "Workload[]"),
    ("get-contenders", {}, "Contender[]"),
    ("get-models", {}, "Model[]"),
    ("get-snapshot", {}, "Snapshot"),
    ("get-watches", {}, "Watch[]"),
    ("get-watch-events", {}, "WatchEvent[]"),
    ("get-notifications", {}, "Notification[]"),
    ("get-activity", {}, "ActivityEntry[]"),
    ("get-session", {}, "Session"),
    ("get-members", {}, "Member[]"),
    ("get-capture", {}, "CaptureSettings"),
    ("get-budget", {}, "EvalBudget"),
    ("estimate-run", {}, "RunEstimate"),
    ("get-live", {}, "LiveState?"),
    ("list-assignments", {}, "ReviewAssignment[]"),
    ("list-sign-offs", {}, "SignOff[]"),
    ("get-account", {}, "AccountStub?"),
    ("get-dashboard", {}, "Dashboard?"),
    ("get-onboarding", {}, "OnboardingState?"),
    ("suggest-models", {}, "ModelSuggestion[]"),
    ("get-preferences", {}, "Preferences"),
    ("list-runs", {}, "RunProgress[]"),
]


def check(name: str, value: Any) -> None:
    if name == "_Overview":
        assert set(value) == {"org", "as_of", "snapshots"}
        assert_shape("Org", value["org"])
        for snap in value["snapshots"]:
            assert set(snap) == {"id", "label", "as_of"}
        return
    if name.endswith("?"):
        if value is None:
            return
        name = name[:-1]
    assert_shape(name, value)


@pytest.mark.parametrize(("route", "query", "shape"), READS, ids=[r[0] for r in READS])
def test_reads_on_a_new_install(
    client: TestClient, route: str, query: dict[str, str], shape: str
) -> None:
    response = client.get(f"/api/v1/{route}", params=query)
    assert response.status_code == 200, response.text
    check(shape, response.json())


def test_a_new_install_starts_setup_at_connect(client: TestClient) -> None:
    onboarding = client.get("/api/v1/get-onboarding").json()
    assert onboarding["step"] == "connect"
    assert onboarding["connect"]["arrivals"] == [] and onboarding["workloads_found"] == []
    assert client.get("/api/v1/get-dashboard").json() is None
    assert client.get("/api/v1/get-snapshot").json()["runs"] == []


def test_reads_with_results(client: TestClient, store: Store, settings: Settings) -> None:
    client.post(
        "/api/v1/import-traffic", content=jsonl(), headers={"content-type": "application/x-ndjson"}
    )
    drain(store, settings)
    workloads = client.get("/api/v1/get-workloads").json()
    for model in ("fake-same", "fake-worse"):
        client.post("/api/v1/add-contender", json={"modelId": model})
    for workload in workloads:
        client.post("/api/v1/build-bench", json={"workloadId": workload["id"]})
    drain(store, settings)
    benches = [w["current_bench_id"] for w in client.get("/api/v1/get-workloads").json()]
    assert all(benches)
    client.post(
        "/api/v1/start-run",
        json={"benchIds": benches[:1], "contenderIds": ["fake-same", "fake-worse"]},
    )
    drain(store, settings)
    case_id = client.get(
        "/api/v1/list-cases", params={"benchId": benches[0], "contenderId": "fake-worse"}
    ).json()[0]["id"]
    client.post(
        "/api/v1/submit-label",
        json={
            "benchId": benches[0],
            "contenderId": "fake-worse",
            "caseId": case_id,
            "human": "baseline",
        },
    )

    for route, query, shape in READS:
        response = client.get(f"/api/v1/{route}", params=query)
        assert response.status_code == 200, f"{route}: {response.text}"
        check(shape, response.json())

    by_id: list[tuple[str, dict[str, str], str]] = [
        ("get-bench", {"benchId": benches[0]}, "Bench"),
        ("list-benches", {"workloadId": workloads[0]["id"]}, "Bench[]"),
        (
            "list-cases",
            {"benchId": benches[0], "contenderId": "fake-same", "filter": "all"},
            "Case[]",
        ),
        ("get-case", {"caseId": case_id}, "Case"),
        ("get-case", {"caseId": f"example:{workloads[0]['id']}"}, "Case"),
        ("get-label-state", {"benchId": benches[0], "contenderId": "fake-worse"}, "LabelState"),
        ("get-rubric", {"workloadId": workloads[0]["id"]}, "Rubric?"),
        ("get-agreement", {"benchId": benches[0]}, "Agreement?"),
        ("list-curation", {"benchId": benches[0]}, "CurationAction[]"),
        ("get-bench-diff", {"fromId": benches[0], "toId": benches[0]}, "BenchDiff?"),
        ("estimate-run", {"benchIds": benches[1], "contenderIds": "fake-same"}, "RunEstimate"),
        ("suggest-models", {"workloadIds": workloads[0]["id"]}, "ModelSuggestion[]"),
    ]
    for route, query, shape in by_id:
        response = client.get(f"/api/v1/{route}", params=query)
        assert response.status_code == 200, f"{route}: {response.text}"
        check(shape, response.json())

    bench = client.get("/api/v1/get-bench", params={"benchId": benches[0]}).json()
    assert [label["case_id"] for label in bench["labels"]] == [case_id]
    snapshot = client.get("/api/v1/get-snapshot").json()
    assert snapshot["bench_states"][0]["label_count"] == 1


def test_unknown_things_are_plain_404s(client: TestClient) -> None:
    for route, query in [
        ("get-bench", {"benchId": "nope-v1"}),
        ("list-benches", {"workloadId": "nope"}),
        ("get-case", {"caseId": "nope-v1:c0001"}),
        ("get-snapshot", {"id": "before"}),
        ("get-job", {"jobId": "job_nope"}),
    ]:
        response = client.get(f"/api/v1/{route}", params=query)
        assert response.status_code == 404, route
        assert response.json()["ok"] is False and response.json()["error"].endswith(".")
