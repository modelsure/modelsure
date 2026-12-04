"""Importing past traffic from files."""

from __future__ import annotations

import gzip
import json
from pathlib import Path

import pytest

from fakes import litellm_batch, make_calls, native_batch
from modelsure.config import Settings
from modelsure.importers import ImportFailed, detect, get_importer, import_file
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
    assert result.rejected == ["line 2: not valid JSON"]


def test_workload_override(tmp_path: Path, store: Store, settings: Settings) -> None:
    path = write_jsonl(tmp_path / "a.jsonl", native_batch(make_calls(6))["requests"])
    import_file(IngestService(store, settings), DEFAULT_ORG, path, workload="Support Desk")
    assert [w["id"] for w in store.list_workloads(DEFAULT_ORG)] == ["support-desk"]


def test_unknown_inputs_explain_themselves(tmp_path: Path) -> None:
    with pytest.raises(ImportFailed, match="Known formats"):
        get_importer("langfuse")
    path = write_jsonl(tmp_path / "odd.jsonl", [{"hello": "world"}])
    with pytest.raises(ImportFailed, match="Pass --format"):
        detect(path)
