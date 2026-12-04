"""Vertex AI request-response logs, exported from BigQuery as newline-delimited JSON."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from modelsure.importers import ImportFailed, detect, import_file
from modelsure.importers.vertex import parse_vertex_row
from modelsure.ingest import IngestService
from modelsure.ingest.record import RequestRecord
from modelsure.store import DEFAULT_ORG, Store

from .conftest import fixture, gzipped_folder

LOG = fixture("vertex", "bigquery-export.jsonl")


def records() -> list[RequestRecord]:
    lines = LOG.read_text(encoding="utf-8").splitlines()
    return [parse_vertex_row(json.loads(line)) for line in lines]


def test_detected_as_beta() -> None:
    importer = detect(LOG)
    assert importer.name == "vertex" and importer.beta


def test_gemini_call() -> None:
    record = records()[0]
    assert record.model == "gemini-3.6-flash" and record.provider == "vertex_ai"
    assert record.messages == [
        {
            "role": "system",
            "content": (
                "You answer shoppers' questions about products. Reply in the shopper's language."
            ),
        },
        {"role": "user", "content": "क्या यह फ़ोन वॉटरप्रूफ़ है?"},
    ]
    assert record.response_content == "हाँ, इसकी IP68 रेटिंग है।"
    assert (record.input_tokens, record.cached_tokens) == (42, 16)
    assert (record.output_tokens, record.reasoning_tokens) == (44, 30)
    assert record.total_ms == pytest.approx(1204)
    assert record.params == {"temperature": 0.3, "max_tokens": 512}
    assert record.external_id == "7310045512345678901"
    assert record.ts.isoformat() == "2026-11-30T09:00:01.204000+00:00"
    assert record.workload == "catalogue-qa"
    assert record.tags["team"] == "search"
    assert record.tags["finish_reason"] == "STOP"


def test_function_calls_and_responses() -> None:
    history, call = records()[1], records()[2]
    assert history.tools == [
        {
            "name": "track_order",
            "description": "Look up where an order is.",
            "parameters": {
                "type": "OBJECT",
                "properties": {"order_id": {"type": "STRING"}},
                "required": ["order_id"],
            },
        }
    ]
    assert [m["role"] for m in history.messages or []] == ["system", "user", "assistant", "tool"]
    assert history.messages is not None
    assert history.messages[2]["tool_calls"][0]["arguments"] == '{"order_id":"OD-881"}'
    assert history.messages[3]["content"] == '{"status":"out for delivery"}'

    assert call.response_content is None and call.streaming
    assert call.response_tool_calls == [
        {"id": "track_order", "name": "track_order", "arguments": '{"order_id":"OD-990"}'}
    ]
    assert call.total_ms == pytest.approx(400)


def test_pictures_and_partner_models() -> None:
    picture, claude = records()[3], records()[4]
    assert picture.modality == "mixed"
    assert picture.messages is not None
    assert picture.messages[1]["media"][0]["url"] == "gs://example-shop-images/p/123.jpg"

    assert claude.model == "claude-sonnet-4-5"
    assert claude.messages is not None and claude.messages[0]["role"] == "system"
    assert claude.response_content == "Blue kurtas Monday, red next week."
    assert (claude.input_tokens, claude.output_tokens) == (30, 9)


def test_folder_of_gzipped_exports_imports_once(
    tmp_path: Path, service: IngestService, store: Store
) -> None:
    folder = gzipped_folder(LOG, tmp_path / "vertex-logs")
    result = import_file(service, DEFAULT_ORG, folder)
    assert result.accepted == 5 and result.bodies_kept == 4
    assert {"catalogue-qa", "order-agent"} <= {w["id"] for w in store.list_workloads(DEFAULT_ORG)}
    again = import_file(service, DEFAULT_ORG, folder)
    assert again.accepted == 0 and again.duplicates == 5


def test_malformed_rows_are_named(tmp_path: Path, service: IngestService) -> None:
    path = tmp_path / "broken.jsonl"
    path.write_text(
        json.dumps({"full_request": {"contents": []}, "logging_time": "2026-11-30 09:00:00 UTC"})
        + "\n"
        + json.dumps({"model": "gemini-3.6-flash", "full_request": '{"contents": ['})
        + "\n",
        encoding="utf-8",
    )
    with pytest.raises(ImportFailed) as failure:
        import_file(service, DEFAULT_ORG, path)
    assert "broken.jsonl line 1: 'model' is required" in str(failure.value)
