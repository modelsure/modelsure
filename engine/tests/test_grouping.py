"""Requests are grouped into workloads by name when given, else by system prompt and tools."""

from __future__ import annotations

from datetime import UTC, datetime

from modelsure.ingest.grouping import fingerprint, slugify, suggest_name, task_type
from modelsure.ingest.record import RequestRecord


def record(system: str, user: str = "hi", **extra: object) -> RequestRecord:
    return RequestRecord(
        ts=datetime(2026, 12, 1, tzinfo=UTC),
        model="m",
        messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
        **extra,  # type: ignore[arg-type]
    )


def test_same_prompt_different_users_share_a_workload() -> None:
    assert fingerprint(record("You sort tickets.", "a")) == fingerprint(
        record("You sort tickets.", "b")
    )


def test_dates_and_spacing_in_the_prompt_do_not_split_a_workload() -> None:
    assert fingerprint(record("Today is 2026-12-01. Sort tickets.")) == fingerprint(
        record("Today is  2026-12-02.  Sort tickets.")
    )


def test_tools_are_part_of_the_fingerprint() -> None:
    tools = [{"name": "lookup", "description": "", "parameters": {}}]
    assert fingerprint(record("Help.")) != fingerprint(record("Help.", tools=tools))


def test_explicit_names_win() -> None:
    named = record("Anything", workload="Support Triage (EU)")
    tagged = record("Anything", tags={"agent_id": "refund-agent"})
    assert fingerprint(named) == "name:support-triage-eu"
    assert suggest_name(tagged, fingerprint(tagged)) == "refund-agent"


def test_names_come_from_the_gist_of_the_prompt() -> None:
    item = record("You are a helpful assistant that triages billing tickets.")
    assert suggest_name(item, fingerprint(item)) == "triages-billing-tickets"
    assert slugify("Hello, World!") == "hello-world"


def test_task_type_guess() -> None:
    assert task_type(record("x", response_content='{"a": 1}')) == "extraction"
    assert task_type(record("x", response_content="Sure.")) == "chat"
    assert (
        task_type(record("x", response_tool_calls=[{"name": "f", "arguments": "{}"}]))
        == "agent-step"
    )
