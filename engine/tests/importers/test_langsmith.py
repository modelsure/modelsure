"""LangSmith runs, exported as JSON or JSON Lines."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from modelsure.importers import ImportFailed, detect, get_importer, import_file, iter_items
from modelsure.ingest import IngestService
from modelsure.ingest.record import RequestRecord
from modelsure.store import DEFAULT_ORG, Store

from .conftest import fixture, gzipped_folder

RUNS = fixture("langsmith", "runs.jsonl")


def llm_runs() -> dict[str, RequestRecord]:
    importer = get_importer("langsmith")
    assert importer.combine is not None
    parsed = {}
    for _, item in importer.combine(iter_items(RUNS)):
        record = importer.parse_item(item)
        if record is not None and record.external_id:
            parsed[record.external_id[-2:]] = record
    return parsed


def test_detected_as_beta() -> None:
    assert detect(RUNS).name == "langsmith"
    assert get_importer("langsmith").beta


def test_serialised_langchain_messages() -> None:
    record = llm_runs()["11"]
    assert record.model == "gpt-4.1-mini" and record.provider == "openai"
    assert record.messages == [
        {
            "role": "system",
            "content": (
                "Extract the applicant's income, existing loans and requested amount as JSON."
            ),
        },
        {"role": "user", "content": "Salary 95,000 a month, car loan EMI 12,000, wants 8 lakh."},
    ]
    assert record.response_content == '{"income": 95000, "emi": 12000, "requested": 800000}'
    assert (record.input_tokens, record.cached_tokens, record.output_tokens) == (64, 32, 22)
    assert (record.first_token_ms, record.total_ms) == (500, 1800)
    assert record.streaming and record.params == {"temperature": 0}
    assert record.trace_id == "0193a1f0-0000-7000-8000-000000000001"
    assert record.tags["thread_id"] == "thread-9"


def test_langgraph_steps_are_named_after_the_graph() -> None:
    records = llm_runs()
    assert records["11"].workload == "credit-agents/extract"
    assert records["12"].workload == "credit-agents/decide"
    assert records["21"].workload == "doc-classify"


def test_tool_calls_and_tools() -> None:
    record = llm_runs()["12"]
    assert record.tools is not None and record.tools[0]["name"] == "fetch_bureau_score"
    assert record.response_content == ""
    assert record.response_tool_calls == [
        {"id": "call_b1", "name": "fetch_bureau_score", "arguments": '{"pan":"ABCDE1234F"}'}
    ]
    assert (record.input_tokens, record.output_tokens) == (120, 18)


def test_type_spelled_messages_text_answers_and_errors() -> None:
    records = llm_runs()
    classify = records["21"]
    assert [m["role"] for m in classify.messages or []] == ["system", "user"]
    assert classify.response_content == "payslip"
    assert classify.tags["tag:kyc"] == "1"
    assert (classify.input_tokens, classify.output_tokens) == (38, 3)

    failed = records["22"]
    assert failed.status == "error" and failed.metadata_only


def test_folder_of_gzipped_exports_imports_once(
    tmp_path: Path, service: IngestService, store: Store
) -> None:
    folder = gzipped_folder(RUNS, tmp_path / "langsmith")
    result = import_file(service, DEFAULT_ORG, folder)
    assert result.accepted == 4 and result.bodies_kept == 3
    assert sum(result.skipped.values()) == 2
    assert {w["id"] for w in store.list_workloads(DEFAULT_ORG)} == {
        "credit-agents-extract",
        "credit-agents-decide",
        "doc-classify",
    }
    again = import_file(service, DEFAULT_ORG, folder)
    assert again.accepted == 0 and again.duplicates == 4


def test_malformed_runs_are_named(tmp_path: Path, service: IngestService) -> None:
    path = tmp_path / "broken.jsonl"
    path.write_text(
        json.dumps({"id": "r", "trace_id": "r", "run_type": "llm", "inputs": {}}) + "\n",
        encoding="utf-8",
    )
    with pytest.raises(ImportFailed, match=r"no model name in 'extra\.metadata\.ls_model_name'"):
        import_file(service, DEFAULT_ORG, path)
