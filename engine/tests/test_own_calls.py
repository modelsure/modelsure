"""ModelSure's own test calls through a gateway never come back as traffic.

The fake endpoint plays a LiteLLM proxy: it records each call ModelSure makes, and
:func:`as_litellm_log` turns it into what the proxy's logging callback would report.
"""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient

from conftest import make_settings
from fakes import FakeOpenAI, as_litellm_log, litellm_batch, make_calls
from modelsure import own_calls
from modelsure.actions import add_contender, request_benchmark, request_run
from modelsure.config import Settings
from modelsure.importers import import_file
from modelsure.ingest import IngestService, create_ingest_app
from modelsure.ingest.formats import parse_litellm_batch
from modelsure.providers import PriceCatalogue
from modelsure.store import DEFAULT_ORG, Store
from test_end_to_end import drain


def _test_through_gateway(store: Store, settings: Settings, fake: FakeOpenAI) -> None:
    """Import traffic, build a benchmark and test one model, as a user would."""
    calls = make_calls(90)
    service = IngestService(store, settings)
    records, _, _ = parse_litellm_batch(litellm_batch(calls))
    service.ingest(DEFAULT_ORG, "litellm", "gateway", records)
    triage = next(w for w in store.list_workloads(DEFAULT_ORG) if w["task_type"] == "extraction")
    request_benchmark(store, DEFAULT_ORG, triage["id"])
    drain(store, settings)
    bench = store.list_benchmarks(DEFAULT_ORG, triage["id"])[0]
    catalogue = PriceCatalogue(settings.prices, use_feed=False)
    contender = add_contender(store, settings, catalogue, DEFAULT_ORG, "fake-same")
    fake.reset()
    request_run(store, DEFAULT_ORG, bench["id"], contender["id"])
    drain(store, settings)


def test_every_call_through_a_gateway_is_marked(
    tmp_path: Path, fake_openai: FakeOpenAI, store: Store
) -> None:
    settings = make_settings(
        tmp_path / "data",
        fake_openai.base_url,
        endpoints=[{"name": "gateway", "base_url": fake_openai.base_url, "kind": "litellm"}],
    )
    _test_through_gateway(store, settings, fake_openai)
    assert fake_openai.requests
    for body, headers in zip(fake_openai.requests, fake_openai.headers, strict=True):
        assert headers[own_calls.HEADER]
        assert body["user"] == own_calls.MARK
        assert own_calls.MARK in body["metadata"]["tags"]


def test_a_plain_endpoint_gets_the_header_and_user_but_no_metadata(
    store: Store, settings: Settings, fake_openai: FakeOpenAI
) -> None:
    _test_through_gateway(store, settings, fake_openai)
    assert fake_openai.requests
    assert all("metadata" not in body for body in fake_openai.requests)
    assert all(body["user"] == own_calls.MARK for body in fake_openai.requests)


def test_the_gateway_log_of_a_test_call_is_dropped_live_and_on_import(
    tmp_path: Path, fake_openai: FakeOpenAI, store: Store
) -> None:
    settings = make_settings(
        tmp_path / "data",
        fake_openai.base_url,
        endpoints=[{"name": "gateway", "base_url": fake_openai.base_url, "kind": "litellm"}],
    )
    _test_through_gateway(store, settings, fake_openai)
    echoed = [
        as_litellm_log(body, headers)
        for body, headers in zip(fake_openai.requests, fake_openai.headers, strict=True)
    ]
    before = store.count_requests(DEFAULT_ORG)["requests"]

    key, _ = store.create_ingest_key(DEFAULT_ORG, "gateway")
    with TestClient(create_ingest_app(settings, store)) as client:
        reply = client.post(
            "/ingest/v1/litellm", json=echoed, headers={"Authorization": f"Bearer {key}"}
        ).json()
    assert reply["accepted"] == 0
    assert reply["skipped_reasons"] == {own_calls.SKIP_REASON: len(echoed)}

    logs = tmp_path / "gateway-logs.jsonl"
    logs.write_text("\n".join(json.dumps(item) for item in echoed), encoding="utf-8")
    real = litellm_batch(make_calls(3))
    with logs.open("a", encoding="utf-8") as out:
        out.write("\n" + "\n".join(json.dumps(item) for item in real))
    imported = import_file(IngestService(store, settings), DEFAULT_ORG, logs)
    assert imported.skipped[own_calls.SKIP_REASON] == len(echoed)
    assert imported.accepted == 3
    assert store.count_requests(DEFAULT_ORG)["requests"] == before + 3


def test_each_mark_alone_is_enough_and_text_never_counts() -> None:
    assert own_calls.is_own({"end_user": own_calls.MARK})
    assert own_calls.is_own({"request_tags": [own_calls.MARK]})
    assert own_calls.is_own({"metadata": {"requester_custom_headers": {own_calls.HEADER: "1"}}})
    assert own_calls.is_own({"request": {"user": own_calls.MARK, "messages": []}})
    assert own_calls.is_own({"http.request.header.x-modelsure-run": "1"})
    # Someone typing the word into a prompt or an answer is still traffic.
    said = {"messages": [{"role": "user", "content": own_calls.MARK}]}
    assert not own_calls.is_own({**said, "response": {"content": own_calls.MARK}})
