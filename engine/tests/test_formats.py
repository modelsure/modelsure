"""Each wire format becomes the same normalised record."""

from __future__ import annotations

import json

from fakes import litellm_batch, make_calls, native_batch, otlp_batch
from modelsure.ingest.formats import parse_litellm, parse_native, parse_otlp


def test_native_requests() -> None:
    records, problems = parse_native(native_batch(make_calls(3)))
    assert problems == []
    first = records[0]
    assert first.model == "fake-base" and first.provider == "acme"
    assert first.messages and first.messages[0]["role"] == "system"
    assert first.response_content and json.loads(first.response_content)["category"]
    assert first.first_token_ms == 120.0 and first.external_id == "native-0"
    assert (
        records[1].response_tool_calls
        and records[1].response_tool_calls[0]["name"] == "lookup_order"
    )


def test_native_rejects_items_without_a_model() -> None:
    records, problems = parse_native(
        {"requests": [{"messages": []}, native_batch(make_calls(1))["requests"][0]]}
    )
    assert len(records) == 1 and problems == ["requests[0]: 'model' is required"]


def test_otlp_reads_all_three_message_styles_alike() -> None:
    calls = make_calls(9)
    records, problems = parse_otlp(otlp_batch(calls))
    assert problems == []
    assert len(records) == 9  # the unrelated HTTP span is skipped
    for call, record in zip(calls, records, strict=True):
        assert record.messages == call.messages
        assert (record.response_content or None) == call.content
        assert [c["name"] for c in record.response_tool_calls or []] == [
            c["name"] for c in call.tool_calls or []
        ]
        assert record.input_tokens == call.input_tokens
        assert record.total_ms == call.total_ms
        assert record.first_token_ms == call.first_token_ms
        assert record.tags["service"] == "halden-support"
    assert records[1].tools and records[1].tools[0]["name"] == "lookup_order"


def test_otlp_metadata_only_span() -> None:
    batch = otlp_batch(make_calls(1))
    span = batch["resourceSpans"][0]["scopeSpans"][0]["spans"][1]
    span["attributes"] = [a for a in span["attributes"] if not a["key"].startswith("gen_ai.prompt")]
    span["attributes"] = [
        a for a in span["attributes"] if not a["key"].startswith("gen_ai.completion")
    ]
    records, _ = parse_otlp(batch)
    assert records[0].metadata_only and not records[0].has_body
    assert records[0].input_tokens > 0


def test_litellm_payloads() -> None:
    calls = make_calls(3)
    records, problems = parse_litellm(litellm_batch(calls))
    assert problems == []
    assert [r.messages for r in records] == [c.messages for c in calls]
    assert records[0].first_token_ms == pytest_approx(calls[0].first_token_ms)
    assert records[0].tags["key_alias"] == "support-service"
    assert records[1].tools and records[1].response_tool_calls


def test_litellm_skips_embeddings_and_reads_workload_tags() -> None:
    payload = litellm_batch(make_calls(1))[0]
    embedding = {**payload, "call_type": "aembedding"}
    tagged = {**payload, "request_tags": ["workload:refunds"]}
    records, _ = parse_litellm([embedding, tagged])
    assert len(records) == 1 and records[0].workload == "refunds"


def pytest_approx(value: float) -> object:
    import pytest

    return pytest.approx(value, abs=0.01)
