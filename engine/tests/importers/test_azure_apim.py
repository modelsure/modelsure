"""Azure API Management language model logs (``ApiManagementGatewayLlmLog`` rows)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from modelsure.importers import ImportFailed, detect, get_importer, import_file, iter_items
from modelsure.ingest import IngestService
from modelsure.ingest.record import RequestRecord
from modelsure.store import DEFAULT_ORG, Store

from .conftest import fixture, gzipped_folder

LOG = fixture("azure_apim", "llm-log.jsonl")
CSV = fixture("azure_apim", "llm-log.csv")


def exchanges(path: Path) -> dict[str, RequestRecord]:
    importer = get_importer("azure-apim")
    assert importer.combine is not None
    parsed = {}
    for _, item in importer.combine(iter_items(path)):
        record = importer.parse_item(item)
        assert record is not None and record.external_id is not None
        parsed[record.external_id[-2:]] = record
    return parsed


def test_detected_as_beta() -> None:
    importer = detect(LOG)
    assert importer.name == "azure-apim" and importer.beta
    assert importer.description.endswith("(beta)")
    assert detect(CSV).name == "azure-apim"


@pytest.mark.parametrize("path", [LOG, CSV])
def test_one_exchange_per_correlation_id(path: Path) -> None:
    records = exchanges(path)
    assert sorted(records) == ["a1", "b2", "c3"]

    simple = records["a1"]
    assert simple.model == "gpt-5.4-mini" and simple.provider == "azure"
    assert simple.tags["azure_deployment"] == "chat-prod"
    assert [m["role"] for m in simple.messages or []] == ["system", "user"]
    assert simple.response_content == "Yes, Thursday at 10:00 is free. Shall I book it?"
    assert (simple.input_tokens, simple.output_tokens) == (48, 16)
    assert not simple.streaming and simple.has_body


@pytest.mark.parametrize("path", [LOG, CSV])
def test_split_rows_are_joined_in_sequence_order(path: Path) -> None:
    split = exchanges(path)["b2"]
    assert split.messages is not None
    assert split.messages[1]["content"].startswith("Here is my full service history")
    assert split.messages[1]["content"].count("oil change") == 20
    assert split.response_content == "Next due: an oil change and a brake check."
    assert (split.input_tokens, split.output_tokens) == (412, 35)
    assert split.streaming
    assert split.ts.isoformat() == "2026-11-28T08:16:40.500000+00:00"


def test_deployment_names_the_model_when_the_model_is_missing() -> None:
    agent = exchanges(LOG)["c3"]
    assert agent.model == "booking-agent"
    assert agent.response_content is None
    assert agent.response_tool_calls == [
        {"id": "call_7", "name": "book_slot", "arguments": '{"day":"saturday","time":"09:00"}'}
    ]
    assert agent.has_body


def test_folder_of_gzipped_exports_imports_once(
    tmp_path: Path, service: IngestService, store: Store
) -> None:
    folder = gzipped_folder(LOG, tmp_path / "apim", parts=1)
    result = import_file(service, DEFAULT_ORG, folder)
    assert result.accepted == 3 and result.bodies_kept == 3 and not result.rejected
    assert len(store.list_workloads(DEFAULT_ORG)) == 2
    again = import_file(service, DEFAULT_ORG, folder)
    assert again.accepted == 0 and again.duplicates == 3


def test_workload_column_names_the_workload(tmp_path: Path, service: IngestService) -> None:
    row = json.loads(LOG.read_text(encoding="utf-8").splitlines()[0])
    path = tmp_path / "named.jsonl"
    path.write_text(json.dumps({**row, "Workload": "Service bookings"}) + "\n", encoding="utf-8")
    result = import_file(service, DEFAULT_ORG, path)
    assert result.workloads == {"service-bookings"}


def test_malformed_rows_are_named(tmp_path: Path, service: IngestService) -> None:
    path = tmp_path / "broken.jsonl"
    path.write_text(
        json.dumps({"CorrelationId": "x-1", "PromptTokens": 3, "RequestMessages": "[]"}) + "\n",
        encoding="utf-8",
    )
    with pytest.raises(ImportFailed, match="'ModelName' or 'DeploymentName' is required"):
        import_file(service, DEFAULT_ORG, path)

    cut = tmp_path / "cut.jsonl"
    cut.write_text(
        json.dumps(
            {"CorrelationId": "x-2", "ModelName": "gpt-5.4-mini", "RequestMessages": '[{"role":'}
        )
        + "\n",
        encoding="utf-8",
    )
    with pytest.raises(ImportFailed, match="not valid JSON once joined"):
        import_file(service, DEFAULT_ORG, cut)
