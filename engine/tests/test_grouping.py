"""Requests are grouped into workloads by name when given, else by system prompt and tools."""

from __future__ import annotations

from datetime import UTC, datetime

from modelsure.config import Settings
from modelsure.ingest import IngestService
from modelsure.ingest.grouping import (
    fingerprint,
    prompt_fingerprint,
    slugify,
    suggest_name,
    task_type,
)
from modelsure.ingest.record import RequestRecord
from modelsure.store import DEFAULT_ORG, Store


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


def test_group_by_splits_a_workload_by_tag() -> None:
    acme = record("You answer billing questions.", tags={"tenant_id": "acme"})
    globex = record("You answer billing questions.", tags={"tenant_id": "globex"})
    assert fingerprint(acme) == fingerprint(globex)
    split = ("workload", "tags.tenant_id")
    assert fingerprint(acme, split) != fingerprint(globex, split)
    assert suggest_name(acme, fingerprint(acme, split)) == "answer-billing-questions-acme"


def test_edge_fingerprint_matches_the_server_and_groups_metadata_only_calls() -> None:
    full = record("You answer billing questions.")
    counted_only = RequestRecord(
        ts=full.ts,
        model="m",
        metadata_only=True,
        fingerprint=prompt_fingerprint(full.system_prompt, []),
    )
    assert fingerprint(counted_only) == fingerprint(full)


def test_workloads_group_by_setting_is_used_at_ingest(store: Store, settings: Settings) -> None:
    configured = Settings.model_validate(
        {**settings.model_dump(), "workloads": {"group_by": ["tags.tenant_id"]}}
    )
    service = IngestService(store, configured)
    records = [
        record("You answer billing questions.", tags={"tenant_id": tenant})
        for tenant in ("acme", "globex", "acme")
    ]
    service.ingest(DEFAULT_ORG, "file", "t.jsonl", records, share_gate=False)
    counts = {w["id"]: w["request_count"] for w in store.list_workloads(DEFAULT_ORG)}
    assert counts == {"answer-billing-questions-acme": 2, "answer-billing-questions-globex": 1}
