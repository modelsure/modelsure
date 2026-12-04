"""AWS Bedrock model invocation logs, as S3 and CloudWatch Logs deliver them."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from modelsure.importers import ImportFailed, detect, import_file
from modelsure.importers.bedrock import parse_bedrock_log
from modelsure.ingest import IngestService
from modelsure.ingest.record import RequestRecord
from modelsure.store import DEFAULT_ORG, Store

from .conftest import fixture, gzipped_folder

LOG = fixture("bedrock", "invocations.jsonl")


def records() -> dict[str, RequestRecord | None]:
    lines = LOG.read_text(encoding="utf-8").splitlines()
    parsed = [parse_bedrock_log(json.loads(line)) for line in lines]
    return {
        json.loads(line)["requestId"]: record for line, record in zip(lines, parsed, strict=True)
    }


def test_detected() -> None:
    assert detect(LOG).name == "bedrock"
    assert detect(fixture("bedrock", "cloudwatch-export.json")).name == "bedrock"


def test_converse_call_with_tools() -> None:
    record = records()["req-converse-1"]
    assert record is not None
    assert record.model == "apac.anthropic.claude-sonnet-4-5-20250929-v1:0"
    assert record.provider == "bedrock"
    assert [m["role"] for m in record.messages or []] == ["system", "user", "assistant", "tool"]
    assert record.messages is not None
    assert record.messages[2]["tool_calls"] == [
        {"id": "tooluse_1", "name": "lookup_order", "arguments": '{"order_id":"4411"}'}
    ]
    assert record.messages[3] == {
        "role": "tool",
        "tool_call_id": "tooluse_1",
        "content": '{"status":"shipped"}',
    }
    assert record.tools is not None and record.tools[0]["name"] == "lookup_order"
    assert record.tools[0]["parameters"]["required"] == ["order_id"]
    assert record.response_content == "Order 4411 has shipped."
    assert (record.input_tokens, record.cached_tokens, record.output_tokens) == (150, 30, 18)
    assert record.total_ms == 812
    assert record.params == {"temperature": 0.2, "max_tokens": 512}
    assert record.external_id == "req-converse-1"
    assert record.workload == "support-triage"
    assert record.tags["tenant_id"] == "tenant-a"
    assert record.tags["principal"].endswith("assumed-role/chat-service/session-1")
    assert record.has_body


def test_answers_that_call_tools() -> None:
    record = records()["req-converse-2"]
    assert record is not None
    assert record.response_content == "Let me check that order."
    assert record.response_tool_calls == [
        {"id": "tooluse_2", "name": "lookup_order", "arguments": '{"order_id":"5520"}'}
    ]


def test_streams_are_folded_into_one_answer() -> None:
    converse = records()["req-stream-1"]
    assert converse is not None
    assert converse.model == "apac.amazon.nova-pro-v1:0"
    assert converse.tags["bedrock_model_arn"].startswith("arn:aws:bedrock:")
    assert converse.response_content == '{"decision": "approve"}'
    assert converse.streaming and converse.total_ms == 455

    anthropic = records()["req-invoke-stream-1"]
    assert anthropic is not None
    assert anthropic.response_content == '{"decision": "reject"}'
    assert (anthropic.first_token_ms, anthropic.total_ms) == (233, 702)


def test_invoke_model_bodies() -> None:
    claude = records()["req-invoke-1"]
    assert claude is not None
    assert claude.messages == [
        {
            "role": "system",
            "content": "Classify the product review as approve or reject. Reply in JSON.",
        },
        {"role": "user", "content": "The lens scratched in a week."},
    ]
    assert claude.response_content == '{"decision": "reject"}'
    assert claude.params == {"max_tokens": 200}

    titan = records()["req-titan-text-1"]
    assert titan is not None and titan.has_body
    assert titan.response_content == "Welcome aboard, we are glad you are here."


def test_what_cannot_be_replayed_keeps_metadata_only() -> None:
    llama = records()["req-llama-1"]
    assert llama is not None
    assert llama.metadata_only and (llama.input_tokens, llama.output_tokens) == (33, 21)
    large = records()["req-large-1"]
    assert large is not None
    assert large.metadata_only and large.input_tokens == 41250
    assert records()["req-embed-1"] is None


def test_folder_of_gzipped_logs_imports_once(
    tmp_path: Path, service: IngestService, store: Store
) -> None:
    gzipped_folder(LOG, tmp_path / "AWSLogs" / "111122223333" / "BedrockModelInvocationLogs")
    result = import_file(service, DEFAULT_ORG, tmp_path / "AWSLogs")
    assert result.accepted == 8 and result.bodies_kept == 6
    assert sum(result.skipped.values()) == 1
    assert {w["id"] for w in store.list_workloads(DEFAULT_ORG)} >= {
        "support-triage",
        "review-moderation",
    }
    again = import_file(service, DEFAULT_ORG, tmp_path / "AWSLogs")
    assert again.accepted == 0 and again.duplicates == 8


def test_cloudwatch_export(service: IngestService) -> None:
    result = import_file(service, DEFAULT_ORG, fixture("bedrock", "cloudwatch-export.json"))
    assert result.accepted == 2 and result.bodies_kept == 2


def test_malformed_records_are_named(tmp_path: Path, service: IngestService) -> None:
    path = tmp_path / "broken.jsonl"
    good = LOG.read_text(encoding="utf-8").splitlines()[0]
    path.write_text(
        good + "\n" + json.dumps({"schemaType": "ModelInvocationLog", "requestId": "x"}) + "\n",
        encoding="utf-8",
    )
    result = import_file(service, DEFAULT_ORG, path)
    assert result.accepted == 1
    assert result.rejected == ["broken.jsonl line 2: 'modelId' is required"]

    only_bad = tmp_path / "bad.jsonl"
    only_bad.write_text(json.dumps({"schemaType": "ModelInvocationLog"}) + "\n", encoding="utf-8")
    with pytest.raises(ImportFailed, match="'modelId' is required"):
        import_file(service, DEFAULT_ORG, only_bad)
