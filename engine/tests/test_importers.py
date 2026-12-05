"""Importing past traffic from files."""

from __future__ import annotations

import gzip
import io
import json
from pathlib import Path

import pytest

from fakes import litellm_batch, make_calls, native_batch
from modelsure.config import Settings
from modelsure.importers import (
    ImportFailed,
    detect,
    get_importer,
    import_file,
    nothing_kept_reason,
)
from modelsure.ingest import IngestService
from modelsure.store import DEFAULT_ORG, Store


def openai_pairs(count: int) -> list[dict[str, object]]:
    pairs = []
    for call in make_calls(count):
        message: dict[str, object] = {"role": "assistant", "content": call.content}
        if call.tool_calls:
            message["tool_calls"] = [
                {
                    "id": c["id"],
                    "type": "function",
                    "function": {"name": c["name"], "arguments": c["arguments"]},
                }
                for c in call.tool_calls
            ]
        pairs.append(
            {
                "ts": call.ts.isoformat(),
                "request": {"model": call.model, "messages": call.messages, "tools": call.tools},
                "response": {
                    "id": f"chatcmpl-{call.ts.timestamp()}",
                    "model": call.model,
                    "choices": [{"index": 0, "message": message}],
                    "usage": {
                        "prompt_tokens": call.input_tokens,
                        "completion_tokens": call.output_tokens,
                    },
                },
            }
        )
    return pairs


def write_jsonl(path: Path, items: list[object]) -> Path:
    path.write_text("\n".join(json.dumps(i) for i in items) + "\n", encoding="utf-8")
    return path


@pytest.mark.parametrize(
    ("name", "items"),
    [
        ("native", native_batch(make_calls(6))["requests"]),
        ("openai", openai_pairs(6)),
        ("litellm", litellm_batch(make_calls(6))),
    ],
)
def test_each_format_is_detected_and_imported(
    tmp_path: Path, store: Store, settings: Settings, name: str, items: list[object]
) -> None:
    path = write_jsonl(tmp_path / f"{name}.jsonl", items)
    assert detect(path).name == name
    result = import_file(IngestService(store, settings), DEFAULT_ORG, path)
    assert result.accepted == 6 and result.bodies_kept == 6 and len(result.workloads) == 3


def test_json_documents_and_gzip(tmp_path: Path, store: Store, settings: Settings) -> None:
    path = tmp_path / "batch.json.gz"
    path.write_bytes(gzip.compress(json.dumps(native_batch(make_calls(4))).encode()))
    result = import_file(IngestService(store, settings), DEFAULT_ORG, path, format_name="native")
    assert result.accepted == 4


def test_bad_lines_are_reported_not_fatal(tmp_path: Path, store: Store, settings: Settings) -> None:
    path = tmp_path / "mixed.jsonl"
    good = native_batch(make_calls(2))["requests"]
    path.write_text(
        json.dumps(good[0]) + "\nnot json\n" + json.dumps(good[1]) + "\n", encoding="utf-8"
    )
    result = import_file(IngestService(store, settings), DEFAULT_ORG, path, format_name="native")
    assert result.accepted == 2
    assert result.rejected == ["mixed.jsonl line 2: not valid JSON: not json"]


def test_workload_override(tmp_path: Path, store: Store, settings: Settings) -> None:
    path = write_jsonl(tmp_path / "a.jsonl", native_batch(make_calls(6))["requests"])
    import_file(IngestService(store, settings), DEFAULT_ORG, path, workload="Support Desk")
    assert [w["id"] for w in store.list_workloads(DEFAULT_ORG)] == ["support-desk"]


def test_unknown_inputs_explain_themselves(tmp_path: Path) -> None:
    with pytest.raises(ImportFailed, match="Known formats"):
        get_importer("nosuchformat")
    path = write_jsonl(tmp_path / "odd.jsonl", [{"hello": "world"}])
    with pytest.raises(ImportFailed, match="Pass --format"):
        detect(path)


def test_folders_globs_and_gzip_are_read(tmp_path: Path, store: Store, settings: Settings) -> None:
    folder = tmp_path / "logs" / "2026" / "12"
    folder.mkdir(parents=True)
    calls = native_batch(make_calls(6))["requests"]
    write_jsonl(folder / "a.jsonl", calls[:3])
    (folder / "b.jsonl.gz").write_bytes(
        gzip.compress("\n".join(map(json.dumps, calls[3:])).encode())
    )
    (folder / "notes.md").write_text("not traffic", encoding="utf-8")
    service = IngestService(store, settings)
    assert import_file(service, DEFAULT_ORG, tmp_path / "logs").accepted == 6
    by_glob = import_file(service, DEFAULT_ORG, f"{tmp_path}/logs/**/*.jsonl*")
    assert (by_glob.accepted, by_glob.duplicates) == (0, 6)  # the same files, found by a glob


def test_the_flat_line_from_the_docs_is_imported(
    tmp_path: Path, store: Store, settings: Settings
) -> None:
    line = {
        "id": "req_01JBX4Q8M2",
        "timestamp": "2026-10-14T09:21:07Z",
        "model": "gpt-4o-mini-2024-07-18",
        "metadata": {"workload": "support-triage"},
        "temperature": 0,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": "You triage support tickets."},
            {"role": "user", "content": "charged twice for premium plan ₹6,120 pls refund asap"},
        ],
        "response": {
            "id": "chatcmpl-AZ91",
            "model": "gpt-4o-mini-2024-07-18",
            "choices": [
                {"index": 0, "message": {"role": "assistant", "content": '{"category":"billing"}'}}
            ],
            "usage": {"prompt_tokens": 236, "completion_tokens": 19},
        },
    }
    path = write_jsonl(tmp_path / "support.jsonl", [line])
    assert detect(path).name == "openai"
    result = import_file(IngestService(store, settings), DEFAULT_ORG, path)
    assert (result.accepted, result.bodies_kept) == (1, 1)
    assert [w["id"] for w in store.list_workloads(DEFAULT_ORG)] == ["support-triage"]


def test_lines_without_ids_are_not_imported_twice(
    tmp_path: Path, store: Store, settings: Settings
) -> None:
    items = native_batch(make_calls(4))["requests"]
    for item in items:
        del item["id"]
    path = write_jsonl(tmp_path / "no-ids.jsonl", items)
    service = IngestService(store, settings)
    assert import_file(service, DEFAULT_ORG, path).accepted == 4
    again = import_file(service, DEFAULT_ORG, path)
    assert (again.accepted, again.duplicates) == (0, 4)


def test_the_same_requests_under_another_file_name_are_not_imported_twice(
    tmp_path: Path, store: Store, settings: Settings
) -> None:
    with_ids = native_batch(make_calls(4))["requests"]
    without_ids = [{k: v for k, v in item.items() if k != "id"} for item in with_ids]
    service = IngestService(store, settings)
    for items in (with_ids, without_ids):
        first = write_jsonl(tmp_path / "logs-monday.jsonl", items)
        copy = write_jsonl(tmp_path / "copy-of-logs.jsonl", items)
        assert import_file(service, DEFAULT_ORG, first).accepted == 4
        again = import_file(service, DEFAULT_ORG, copy)
        assert (again.accepted, again.duplicates) == (0, 4)
        # Nothing new arrived, so the copy is not listed as a source of traffic.
        assert [s["name"] for s in store.list_sources(DEFAULT_ORG)] == ["logs-monday.jsonl"]
        store.purge_org(DEFAULT_ORG)
        store.ensure_org(DEFAULT_ORG, "Default")


def test_nothing_usable_fails_quoting_the_first_problem(
    tmp_path: Path, store: Store, settings: Settings
) -> None:
    path = tmp_path / "broken.jsonl"
    path.write_text('{"usage": {}, "latency": {}, "model": ""}\n', encoding="utf-8")
    with pytest.raises(ImportFailed, match=r"broken.jsonl line 1: 'model' is required"):
        import_file(IngestService(store, settings), DEFAULT_ORG, path, format_name="native")


def test_an_import_with_nothing_to_test_says_why(
    tmp_path: Path, store: Store, settings: Settings
) -> None:
    items = native_batch(make_calls(3))["requests"]
    for item in items:
        item.update(metadata_only=True, messages=None, response={})
    path = write_jsonl(tmp_path / "meta.jsonl", items)
    result = import_file(IngestService(store, settings), DEFAULT_ORG, path)
    reason = nothing_kept_reason(result)
    assert reason is not None and "no prompt and answer were sent (3)" in reason


def test_buckets_are_listed_and_read(store: Store, settings: Settings) -> None:
    body = "\n".join(json.dumps(i) for i in native_batch(make_calls(3))["requests"]).encode()

    class FakeS3:
        def get_paginator(self, _: str) -> FakeS3:
            return self

        def paginate(self, Bucket: str, Prefix: str) -> list[dict[str, object]]:
            assert (Bucket, Prefix) == ("litellm-logs", "prod/")
            return [{"Contents": [{"Key": "prod/a.jsonl.gz"}, {"Key": "prod/readme.md"}]}]

        def get_object(self, Bucket: str, Key: str) -> dict[str, object]:
            assert Key == "prod/a.jsonl.gz"
            return {"Body": io.BytesIO(gzip.compress(body))}

    result = import_file(
        IngestService(store, settings), DEFAULT_ORG, "s3://litellm-logs/prod/", client=FakeS3()
    )
    assert result.accepted == 3
