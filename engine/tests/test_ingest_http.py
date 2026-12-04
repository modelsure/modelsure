"""The ingest endpoints: keys, errors and formats over HTTP."""

from __future__ import annotations

import gzip
import json
from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from fakes import make_calls, native_batch
from modelsure.config import Settings
from modelsure.ingest import create_ingest_app
from modelsure.store import DEFAULT_ORG, Store


@pytest.fixture
def client(store: Store, settings: Settings) -> Iterator[TestClient]:
    with TestClient(create_ingest_app(settings, store)) as test_client:
        yield test_client


@pytest.fixture
def auth(store: Store) -> dict[str, str]:
    key, _ = store.create_ingest_key(DEFAULT_ORG, "test")
    return {"Authorization": f"Bearer {key}"}


def test_requests_need_a_valid_key(client: TestClient, store: Store) -> None:
    missing = client.get("/ingest/v1/ping")
    assert missing.status_code == 401 and "modelsure keys create" in missing.json()["error"]
    wrong = client.get("/ingest/v1/ping", headers={"Authorization": "Bearer msk_ing_nope"})
    assert wrong.status_code == 401


def test_revoked_keys_stop_working(client: TestClient, store: Store) -> None:
    key, row = store.create_ingest_key(DEFAULT_ORG, "temp")
    headers = {"Authorization": f"Bearer {key}"}
    assert client.get("/ingest/v1/ping", headers=headers).status_code == 200
    assert store.revoke_ingest_key(DEFAULT_ORG, row["id"])
    assert client.get("/ingest/v1/ping", headers=headers).status_code == 401


def test_ping_names_the_org(client: TestClient, auth: dict[str, str]) -> None:
    assert client.get("/ingest/v1/ping", headers=auth).json() == {
        "ok": True,
        "org": "default",
        "region": None,
    }


def test_gzip_bodies_are_accepted(client: TestClient, auth: dict[str, str]) -> None:
    body = gzip.compress(json.dumps(native_batch(make_calls(3))).encode())
    response = client.post(
        "/ingest/v1/requests",
        content=body,
        headers={**auth, "Content-Encoding": "gzip", "Content-Type": "application/json"},
    )
    assert response.status_code == 200 and response.json()["accepted"] == 3


def test_clear_errors_for_bad_bodies(client: TestClient, auth: dict[str, str]) -> None:
    not_json = client.post("/ingest/v1/requests", content=b"{nope", headers=auth)
    assert not_json.status_code == 400 and "not valid JSON" in not_json.json()["error"]
    wrong_shape = client.post("/ingest/v1/traces", json={"spans": []}, headers=auth)
    assert wrong_shape.status_code == 400 and "resourceSpans" in wrong_shape.json()["error"]
    protobuf = client.post(
        "/ingest/v1/traces",
        content=b"\x00",
        headers={**auth, "Content-Type": "application/x-protobuf"},
    )
    assert protobuf.status_code == 415 and "http/json" in protobuf.json()["error"]


def test_partial_success_is_reported_the_otlp_way(client: TestClient, auth: dict[str, str]) -> None:
    span = {"spanId": "ab", "attributes": [{"key": "gen_ai.system", "value": {"stringValue": "x"}}]}
    body = {"resourceSpans": [{"scopeSpans": [{"spans": [span]}]}]}
    response = client.post("/ingest/v1/traces", json=body, headers=auth)
    assert response.json()["partialSuccess"]["rejectedSpans"] == 1


def test_static_token_maps_to_the_default_org(store: Store, settings: Settings) -> None:
    configured = settings.model_copy(update={"ingest_token": "local-secret-token"})
    with TestClient(create_ingest_app(configured, store)) as client:
        response = client.get(
            "/ingest/v1/ping", headers={"Authorization": "Bearer local-secret-token"}
        )
    assert response.json()["org"] == "default"


def test_secrets_are_masked_before_storage(
    client: TestClient, auth: dict[str, str], store: Store
) -> None:
    batch = native_batch(make_calls(1))
    batch["requests"][0]["messages"][1]["content"] = "my key is sk-abcdefghijklmnopqrstuvwxyz123 ok"
    client.post("/ingest/v1/requests", json=batch, headers=auth)
    workload = store.list_workloads(DEFAULT_ORG)[0]
    stored = store.request_body(store.bodied_requests(DEFAULT_ORG, workload["id"])[0])
    assert stored["messages"][1]["content"] == "my key is <API_KEY_1> ok"
