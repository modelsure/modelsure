"""OTLP spans from agent frameworks: names from LangChain and LangGraph, one record per call."""

from __future__ import annotations

import json
from typing import Any

from modelsure.ingest.formats import RecentCalls, parse_otlp_batch


def attr(key: str, value: Any) -> dict[str, Any]:
    if isinstance(value, int):
        return {"key": key, "value": {"intValue": str(value)}}
    return {"key": key, "value": {"stringValue": value}}


def span(span_id: str, parent: str | None, **attributes: Any) -> dict[str, Any]:
    return {
        "traceId": "0" * 31 + "1",
        "spanId": span_id,
        **({"parentSpanId": parent} if parent else {}),
        "startTimeUnixNano": "1764900000000000000",
        "endTimeUnixNano": "1764900000400000000",
        "attributes": [attr(k.replace("__", "."), v) for k, v in attributes.items()],
    }


def llm(span_id: str, parent: str | None, model: str, **extra: Any) -> dict[str, Any]:
    return span(
        span_id,
        parent,
        gen_ai__system="openai",
        gen_ai__request__model=model,
        gen_ai__prompt__0__role="user",
        gen_ai__prompt__0__content="Score this borrower.",
        gen_ai__completion__0__content="Low risk.",
        **extra,
    )


def batch(*spans: dict[str, Any]) -> dict[str, Any]:
    return {"resourceSpans": [{"scopeSpans": [{"spans": list(spans)}]}]}


LANGGRAPH_RUN = (
    span("a1", None, traceloop__workflow__name="credit-agent", traceloop__span__kind="workflow"),
    span("b1", "a1", traceloop__entity__name="planner", langgraph__node="planner"),
    llm("c1", "b1", "gpt-4.1", traceloop__workflow__name="credit-agent"),
    llm("d1", "c1", "gpt-4.1-2025-04-14", gen_ai__usage__input_tokens=12),
)


def test_a_wrapper_and_the_client_span_are_one_call() -> None:
    parsed = parse_otlp_batch(batch(*LANGGRAPH_RUN))
    assert len(parsed.records) == 1
    assert parsed.records[0].model == "gpt-4.1-2025-04-14"
    assert parsed.skipped == {"not a model call": 2, "wraps a model call already counted": 1}


def test_the_wrapper_is_recognised_when_it_arrives_in_a_later_batch() -> None:
    recent = RecentCalls()
    first = parse_otlp_batch(batch(LANGGRAPH_RUN[3]), recent)
    later = parse_otlp_batch(batch(LANGGRAPH_RUN[2]), recent)
    assert len(first.records) == 1 and later.records == []


def test_a_parent_calling_a_different_model_is_its_own_call() -> None:
    parsed = parse_otlp_batch(batch(llm("p", None, "gpt-4.1"), llm("c", "p", "claude-haiku-4-5")))
    assert len(parsed.records) == 2


def test_workloads_are_named_workflow_slash_node() -> None:
    record = parse_otlp_batch(batch(*LANGGRAPH_RUN)).records[0]
    assert record.workload == "credit-agent/planner"
    assert record.tags["agent"] == "credit-agent" and record.tags["node"] == "planner"


def test_langgraph_node_from_openllmetry_association_properties() -> None:
    call = llm(
        "x",
        None,
        "gpt-4.1",
        traceloop__workflow__name="collections",
        traceloop__association__properties__langgraph_node="writer",
    )
    assert parse_otlp_batch(batch(call)).records[0].workload == "collections/writer"


def test_explicit_workload_attribute_wins() -> None:
    call = llm("x", None, "gpt-4.1", modelsure__workload="kyc", traceloop__workflow__name="w")
    assert parse_otlp_batch(batch(call)).records[0].workload == "kyc"


def test_tool_runs_and_agent_spans_without_a_model_are_not_calls() -> None:
    tool = span("t", None, gen_ai__system="openai", gen_ai__operation__name="execute_tool")
    agent = span("g", None, gen_ai__system="openai", gen_ai__operation__name="invoke_agent")
    parsed = parse_otlp_batch(batch(tool, agent))
    assert parsed.records == [] and parsed.problems == []


def test_openinference_llm_spans_are_read() -> None:
    call = span(
        "oi",
        None,
        openinference__span__kind="LLM",
        llm__model_name="gpt-4o-mini",
        llm__provider="openai",
        llm__input_messages__0__message__role="system",
        llm__input_messages__0__message__content="You route borrower questions.",
        llm__input_messages__1__message__role="user",
        llm__input_messages__1__message__content="Where is my loan?",
        llm__output_messages__0__message__role="assistant",
        llm__output_messages__0__message__content="Loan servicing.",
        llm__token_count__prompt=30,
        llm__token_count__completion=4,
        llm__invocation_parameters=json.dumps({"temperature": 0}),
        metadata=json.dumps({"langgraph_node": "router"}),
    )
    record = parse_otlp_batch(batch(call)).records[0]
    assert record.model == "gpt-4o-mini" and record.provider == "openai"
    assert record.system_prompt == "You route borrower questions."
    assert record.response_content == "Loan servicing."
    assert (record.input_tokens, record.output_tokens) == (30, 4)
    assert record.params == {"temperature": 0}
    assert record.workload == "router"
