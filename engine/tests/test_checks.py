"""Deterministic checks and the "same answer" rule."""

from __future__ import annotations

import json

from modelsure.eval.baseline.checks import failed_checks, infer_checks, parse_json, same_answer
from modelsure.eval.types import BenchCase, Output


def case(content: str | None = None, tool_calls: list[dict[str, str]] | None = None) -> BenchCase:
    return BenchCase(
        id="b:c1", index=0, stratum="short", messages=[], tools=None, params={},
        baseline=Output(content=content, tool_calls=tool_calls), source_request_id=None,
        input_hash="h",
    )  # fmt: skip


def labels(i: int) -> str:
    return json.dumps({"category": ["a", "b", "c"][i % 3], "priority": "low", "summary": f"s{i}"})


def test_json_checks_are_inferred_from_json_answers() -> None:
    checks = {c.id: c for c in infer_checks([case(labels(i)) for i in range(30)])}
    assert {"valid_json", "json_fields", "not_empty", "no_refusal"} <= set(checks)
    assert checks["json_fields"].spec["enums"]["category"] == ["a", "b", "c"]
    assert "summary" not in checks["json_fields"].spec["enums"]


def test_json_failures() -> None:
    checks = infer_checks([case(labels(i)) for i in range(30)])
    baseline = Output(content=labels(0))
    assert failed_checks(checks, baseline, Output(content=labels(3))) == []
    assert failed_checks(checks, baseline, Output(content=labels(0)[:-1])) == [
        "valid_json",
        "json_fields",
    ]
    missing = json.dumps({"category": "a", "summary": "s"})
    assert failed_checks(checks, baseline, Output(content=missing)) == ["json_fields"]
    unknown_label = json.dumps({"category": "zzz", "priority": "low", "summary": "s"})
    assert failed_checks(checks, baseline, Output(content=unknown_label)) == ["json_fields"]


def test_tool_call_check() -> None:
    call = {"id": "1", "name": "lookup", "arguments": '{"order_id": "7"}'}
    checks = infer_checks([case(tool_calls=[call])])
    baseline = Output(content=None, tool_calls=[call])
    renamed = {**call, "name": "lookup_v2"}
    other_args = {**call, "arguments": '{"id": "7"}'}
    assert failed_checks(checks, baseline, Output(content=None, tool_calls=[call])) == []
    assert failed_checks(checks, baseline, Output(content=None, tool_calls=[renamed])) == [
        "tool_call"
    ]
    assert failed_checks(checks, baseline, Output(content=None, tool_calls=[other_args])) == [
        "tool_call"
    ]
    assert failed_checks(checks, baseline, Output(content="Your order is on its way.")) == [
        "tool_call"
    ]


def test_empty_and_refusal() -> None:
    checks = infer_checks([case("Sure, here it is.")])
    baseline = Output(content="Sure, here it is.")
    assert failed_checks(checks, baseline, Output(content="  ")) == ["not_empty"]
    assert failed_checks(
        checks, baseline, Output(content="I'm sorry, but I can't help with that.")
    ) == ["no_refusal"]


def test_same_answer_ignores_formatting_only() -> None:
    assert same_answer(
        Output(content='{"a": 1, "b": "X"}'), Output(content='```json\n{"b":"x","a":1}\n```')
    )
    assert same_answer(Output(content="Hello  there."), Output(content="hello there"))
    assert not same_answer(Output(content="Yes"), Output(content="No"))
    a = Output(content=None, tool_calls=[{"name": "f", "arguments": '{"x": 1, "y": 2}'}])
    b = Output(content=None, tool_calls=[{"name": "f", "arguments": '{"y": 2, "x": 1}'}])
    assert same_answer(a, b)
    assert parse_json("not json") is None
