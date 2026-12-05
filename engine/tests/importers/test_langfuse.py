"""Langfuse observations and traces, as the UI and the public API export them."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from modelsure.importers import ImportFailed, detect, get_importer, import_file, iter_items
from modelsure.ingest import IngestService
from modelsure.ingest.record import RequestRecord
from modelsure.store import DEFAULT_ORG, Store

from .conftest import fixture, gzipped_folder

OBSERVATIONS = fixture("langfuse", "observations.jsonl")
TRACE = fixture("langfuse", "api-traces.json")


def generations(path: Path) -> dict[str, RequestRecord]:
    importer = get_importer("langfuse")
    assert importer.combine is not None
    parsed = {}
    for _, item in importer.combine(iter_items(path)):
        record = importer.parse_item(item)
        if record is not None and record.external_id:
            parsed[record.external_id] = record
    return parsed


def test_detected_as_beta() -> None:
    assert detect(OBSERVATIONS).name == "langfuse"
    assert detect(TRACE).name == "langfuse"
    assert get_importer("langfuse").beta


def test_generation() -> None:
    record = generations(OBSERVATIONS)["obs-gen-1"]
    assert record.model == "gpt-5.4-mini"
    assert [m["role"] for m in record.messages or []] == ["system", "user"]
    assert record.response_content == (
        "A customer gets a 401 on the mobile app after a password reset. "
        "Check the token refresh path."
    )
    assert (record.input_tokens, record.cached_tokens, record.output_tokens) == (120, 40, 28)
    assert (record.first_token_ms, record.total_ms) == (420, 1250)
    assert record.params == {"temperature": 0.2, "max_tokens": 300}
    assert (record.external_id, record.trace_id) == ("obs-gen-1", "trace-001")
    assert record.workload == "ticket-summary"
    assert record.tags["environment"] == "production"


def test_tools_errors_and_names() -> None:
    records = generations(OBSERVATIONS)
    routed = records["obs-gen-2"]
    assert routed.tools is not None and routed.tools[0]["name"] == "route"
    assert routed.response_tool_calls == [
        {"id": "call_1", "name": "route", "arguments": '{"team":"billing"}'}
    ]
    assert routed.workload == "route-intent"
    assert (routed.input_tokens, routed.output_tokens) == (64, 12)

    failed = records["obs-gen-3"]
    assert failed.status == "error" and failed.metadata_only
    assert failed.tags["status_message"] == "Request timed out after 30 s"
    assert failed.input_tokens == 40


def test_trace_with_observations_names_the_workload() -> None:
    record = generations(TRACE)["obs-104-gen"]
    assert record.workload == "credit-memo"
    assert record.tags["tag:lending"] == "1" and record.tags["user_id"] == "user-42"
    assert record.response_content == (
        "Applicant income covers the requested amount comfortably; recommend approval."
    )
    assert (record.input_tokens, record.output_tokens, record.reasoning_tokens) == (210, 104, 64)


def test_folder_of_gzipped_exports_imports_once(
    tmp_path: Path, service: IngestService, store: Store
) -> None:
    folder = gzipped_folder(OBSERVATIONS, tmp_path / "langfuse")
    result = import_file(service, DEFAULT_ORG, folder)
    assert result.accepted == 3 and result.bodies_kept == 2
    assert sum(result.skipped.values()) == 1
    assert {w["id"] for w in store.list_workloads(DEFAULT_ORG)} == {
        "ticket-summary",
        "route-intent",
    }
    again = import_file(service, DEFAULT_ORG, folder)
    assert again.accepted == 0 and again.duplicates == 3


def test_malformed_observations_are_named(tmp_path: Path, service: IngestService) -> None:
    path = tmp_path / "broken.jsonl"
    path.write_text(
        json.dumps({"id": "g", "traceId": "t", "type": "GENERATION", "startTime": "x"}) + "\n",
        encoding="utf-8",
    )
    with pytest.raises(ImportFailed, match="'model' is required on a GENERATION observation"):
        import_file(service, DEFAULT_ORG, path)


def test_an_observations_export_is_detected_in_any_spelling(tmp_path: Path) -> None:
    line = json.loads(OBSERVATIONS.read_text(encoding="utf-8").splitlines()[0])
    # The UI's export of generations: lower-case type, or no type at all; blob storage's
    # snake_case names; a JSON document of observations.
    lower = {**line, "type": "generation"}
    untyped = {k: v for k, v in line.items() if k != "type"}
    snake = {
        ("trace_id" if k == "traceId" else "start_time" if k == "startTime" else k): v
        for k, v in untyped.items()
    }
    for index, item in enumerate((lower, untyped, snake)):
        path = tmp_path / f"observations-{index}.jsonl"
        path.write_text(json.dumps(item) + "\n", encoding="utf-8")
        assert detect(path).name == "langfuse", item
        assert get_importer("langfuse").parse_item(item) is not None
    document = tmp_path / "observations.json"
    document.write_text(json.dumps({"observations": [untyped]}), encoding="utf-8")
    assert detect(document).name == "langfuse"


def test_a_litellm_log_with_trace_ids_is_not_taken_for_langfuse(tmp_path: Path) -> None:
    # A LiteLLM proxy's logging payload also has trace_id, startTime, completionStartTime and
    # model_parameters, the fields an untyped Langfuse observation is known by.
    payload = {
        "id": "chatcmpl-1",
        "trace_id": "4f1c",
        "call_type": "acompletion",
        "custom_llm_provider": "gemini",
        "model": "gemini-3.6-flash",
        "model_group": "gemini-3.6-flash",
        "startTime": 1764800000.0,
        "completionStartTime": 1764800000.3,
        "endTime": 1764800001.0,
        "model_parameters": {"temperature": 0.2},
        "messages": [{"role": "user", "content": "Where is my refund?"}],
        "response": {"choices": [{"message": {"role": "assistant", "content": "On its way."}}]},
    }
    path = tmp_path / "litellm-logs.jsonl"
    path.write_text(json.dumps(payload) + "\n", encoding="utf-8")
    assert detect(path).name == "litellm"
