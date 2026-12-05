"""Receiving traffic the way OpenTelemetry tools, LiteLLM and the SDKs send it."""

from __future__ import annotations

import gzip
from collections.abc import Iterator
from typing import Any

import pytest
from fastapi.testclient import TestClient
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
    ExportTraceServiceResponse,
)
from opentelemetry.proto.common.v1.common_pb2 import AnyValue, KeyValue
from sqlalchemy import select

from fakes import litellm_batch, make_calls, native_batch, otlp_batch
from modelsure.config import DeploymentMode, Settings
from modelsure.ingest import create_ingest_app
from modelsure.ingest.grouping import prompt_fingerprint
from modelsure.store import DEFAULT_ORG, Store, schema

LOCAL = ("127.0.0.1", 50000)
REMOTE = ("203.0.113.7", 50000)


@pytest.fixture
def auth(store: Store) -> dict[str, str]:
    key, _ = store.create_ingest_key(DEFAULT_ORG, "test")
    return {"Authorization": f"Bearer {key}"}


@pytest.fixture
def client(store: Store, settings: Settings) -> Iterator[TestClient]:
    with TestClient(create_ingest_app(settings, store), client=REMOTE) as test_client:
        yield test_client


def protobuf_body(calls: int = 2) -> bytes:
    """The OTLP protobuf an OpenTelemetry Collector sends by default."""
    request = ExportTraceServiceRequest()
    scope = request.resource_spans.add().scope_spans.add()
    for i, call in enumerate(make_calls(calls)):
        span = scope.spans.add()
        span.trace_id = bytes.fromhex(f"{i + 1:032x}")
        span.span_id = bytes.fromhex(f"{i + 1:016x}")
        span.name = "chat"
        span.start_time_unix_nano = int(call.ts.timestamp() * 1e9)
        span.end_time_unix_nano = span.start_time_unix_nano + 400_000_000
        for key, value in (
            ("gen_ai.system", "acme"),
            ("gen_ai.request.model", call.model),
            ("gen_ai.prompt.0.role", "system"),
            ("gen_ai.prompt.0.content", call.messages[0]["content"]),
            ("gen_ai.prompt.1.role", "user"),
            ("gen_ai.prompt.1.content", call.messages[1]["content"]),
            ("gen_ai.completion.0.role", "assistant"),
            ("gen_ai.completion.0.content", call.content or "done"),
        ):
            span.attributes.append(KeyValue(key=key, value=AnyValue(string_value=value)))
        span.attributes.append(
            KeyValue(key="gen_ai.usage.input_tokens", value=AnyValue(int_value=42))
        )
    return request.SerializeToString()


@pytest.mark.parametrize("path", ["/ingest/v1/traces", "/v1/traces", "/otlp/v1/traces"])
def test_otlp_json_is_taken_on_every_documented_path(
    client: TestClient, auth: dict[str, str], path: str
) -> None:
    response = client.post(path, json=otlp_batch(make_calls(3)), headers=auth)
    assert response.status_code == 200
    counts = response.json()["modelsure"]
    assert counts["accepted"] == 3
    assert counts["skipped_reasons"] == {"not a model call": 1}
    assert response.headers["X-ModelSure-Accepted"] == "3"


@pytest.mark.parametrize("encoding", [None, "gzip"])
def test_otlp_protobuf_is_accepted_and_answered_in_protobuf(
    client: TestClient, auth: dict[str, str], store: Store, encoding: str | None
) -> None:
    body = protobuf_body(2)
    headers = {**auth, "Content-Type": "application/x-protobuf"}
    if encoding:
        body = gzip.compress(body)
        headers["Content-Encoding"] = encoding
    response = client.post("/v1/traces", content=body, headers=headers)
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/x-protobuf"
    ExportTraceServiceResponse().ParseFromString(response.content)
    assert response.headers["X-ModelSure-Accepted"] == "2"
    stored = store.list_workloads(DEFAULT_ORG)
    assert sum(w["request_count"] for w in stored) == 2


def test_every_route_counts_what_happened(client: TestClient, auth: dict[str, str]) -> None:
    payloads = litellm_batch(make_calls(2))
    payloads.append({**payloads[0], "id": "embed-1", "call_type": "aembedding"})
    reply = client.post("/ingest/v1/litellm", json=payloads, headers=auth).json()
    assert reply["accepted"] == 2 and reply["kept_in_full"] == 2
    assert reply["skipped_reasons"] == {
        "not a chat or text call (embeddings, reranking, moderation)": 1
    }
    again = client.post("/ingest/v1/litellm", json=payloads[:1], headers=auth).json()
    assert again["accepted"] == 0 and again["skipped_reasons"] == {"already received": 1}


def test_this_machine_needs_no_key_on_a_self_hosted_install(
    store: Store, settings: Settings
) -> None:
    app = create_ingest_app(settings, store)
    with TestClient(app, client=LOCAL) as local, TestClient(app, client=REMOTE) as remote:
        assert local.get("/ingest/v1/ping").json()["org"] == DEFAULT_ORG
        assert local.post("/v1/traces", json=otlp_batch(make_calls(1))).status_code == 200
        assert remote.get("/ingest/v1/ping").status_code == 401


@pytest.mark.parametrize(
    "update",
    [
        {"deployment": DeploymentMode.CLOUD},
        {"ingest": {"allow_keyless_localhost": False}},
    ],
)
def test_cloud_or_a_turned_off_setting_always_needs_a_key(
    store: Store, settings: Settings, update: dict[str, Any]
) -> None:
    configured = Settings.model_validate({**settings.model_dump(), **update})
    with TestClient(create_ingest_app(configured, store), client=LOCAL) as local:
        assert local.get("/ingest/v1/ping").status_code == 401


def test_sdk_records_are_not_sampled_twice(store: Store, settings: Settings) -> None:
    sparse = settings.model_copy(
        update={"ingest": settings.ingest.model_copy(update={"body_sample_rate": 0.0})}
    )
    batch = native_batch(make_calls(6))
    for item in batch["requests"]:
        item["edge_sampled"] = True
    with TestClient(create_ingest_app(sparse, store), client=LOCAL) as local:
        reply = local.post("/ingest/v1/requests", json=batch).json()
    assert reply["kept_in_full"] == 6


def test_server_samples_records_that_were_not_sampled_at_the_edge(
    store: Store, settings: Settings
) -> None:
    sparse = settings.model_copy(
        update={"ingest": settings.ingest.model_copy(update={"body_sample_rate": 0.0})}
    )
    with TestClient(create_ingest_app(sparse, store), client=LOCAL) as local:
        reply = local.post("/ingest/v1/requests", json=native_batch(make_calls(4))).json()
    assert reply["kept_in_full"] == 0
    assert reply["metadata_only_reasons"] == {"outside the sample share": 4}


def test_metadata_only_calls_join_their_workload_by_edge_fingerprint(
    store: Store, settings: Settings
) -> None:
    calls = [c for c in make_calls(9) if c.workload == "triage"]
    batch = native_batch(calls)
    system = calls[0].messages[0]["content"]
    for item in batch["requests"][1:]:
        item.update(metadata_only=True, messages=None, response={})
    for item in batch["requests"]:
        item["fingerprint"] = prompt_fingerprint(system, [])
    with TestClient(create_ingest_app(settings, store), client=LOCAL) as local:
        local.post("/ingest/v1/requests", json=batch)
    workloads = store.list_workloads(DEFAULT_ORG)
    assert [w["request_count"] for w in workloads] == [len(calls)]


def test_image_generation_is_kept_as_metadata_and_marked(store: Store, settings: Settings) -> None:
    payload = litellm_batch(make_calls(1))[0]
    payload.update(
        call_type="aimage_generation",
        model="gpt-image-1",
        response={"data": [{"url": "https://cdn.example.test/out/cat.png"}]},
    )
    with TestClient(create_ingest_app(settings, store), client=LOCAL) as local:
        reply = local.post("/ingest/v1/litellm", json=[payload]).json()
    assert reply["accepted"] == 1 and reply["kept_in_full"] == 0
    assert reply["metadata_only_reasons"] == {"not text (image, audio or video)": 1}
    with store.engine.connect() as conn:
        tags = conn.execute(select(schema.requests.c.tags)).scalar_one()
    assert tags["modelsure.modality"] == "image"


@pytest.mark.parametrize("route", ["requests", "litellm", "traces"])
def test_every_route_replies_with_the_count_headers(
    client: TestClient, auth: dict[str, str], route: str
) -> None:
    calls = make_calls(2)
    body: Any = {
        "requests": native_batch(calls),
        "litellm": litellm_batch(calls),
        "traces": otlp_batch(calls),
    }[route]
    response = client.post(f"/ingest/v1/{route}", json=body, headers=auth)
    assert response.status_code == 200, response.text
    assert response.headers["X-ModelSure-Accepted"] == "2"
    assert response.headers["X-ModelSure-Kept-In-Full"].isdigit()
    assert response.headers["X-ModelSure-Skipped"].isdigit()
    assert response.headers["X-ModelSure-Rejected"] == "0"
