"""Bodies are kept at most at the configured share, up to a daily cap per workload."""

from __future__ import annotations

import random

from fakes import make_calls, native_batch
from modelsure.config import Settings
from modelsure.ingest.formats import parse_native
from modelsure.ingest.sampling import (
    passes_share_gate,
    reservoir_decision,
    truncate_body,
    within_share,
)
from modelsure.ingest.service import CAPTURE_SETTING, IngestService
from modelsure.store import DEFAULT_ORG, Store


def test_share_gate_is_deterministic_and_close_to_the_rate() -> None:
    kept = [passes_share_gate("org", f"trace-{i}", 0.05) for i in range(20_000)]
    assert kept == [passes_share_gate("org", f"trace-{i}", 0.05) for i in range(20_000)]
    assert 0.04 < sum(kept) / len(kept) < 0.06
    assert passes_share_gate("org", "t", 1.0) and not passes_share_gate("org", "t", 0.0)


def test_reservoir_keeps_until_the_cap_then_replaces_with_falling_probability() -> None:
    rng = random.Random(1)
    assert reservoir_decision(5, 4, 5, rng).keep
    assert not reservoir_decision(5, 4, 5, rng).evict_one
    replaced = sum(reservoir_decision(1000, 5, 5, rng).keep for _ in range(10_000))
    assert 30 < replaced < 80  # expected 5/1000 of 10,000 = 50
    assert not reservoir_decision(1, 0, 0, rng).keep


def test_share_ceiling_rounds_up_for_small_volumes() -> None:
    assert within_share(1, 1, 0.05)
    assert not within_share(2, 10, 0.05)
    assert within_share(5, 100, 0.05)


def test_long_bodies_are_truncated_and_flagged() -> None:
    body = {"messages": [{"role": "user", "content": "x" * 50_000}], "response": {"content": "ok"}}
    trimmed, truncated = truncate_body(body, 4096)
    assert truncated
    assert len(str(trimmed)) < 5000
    assert trimmed["messages"][0]["content"].endswith("[truncated by ModelSure]")
    assert truncate_body({"a": "short"}, 4096) == ({"a": "short"}, False)


def test_daily_cap_holds_across_a_busy_day(store: Store, settings: Settings) -> None:
    store.put_setting(
        DEFAULT_ORG,
        CAPTURE_SETTING,
        {"default_sample_rate": 1.0, "max_bodies_per_workload_per_day": 5},
    )
    records, _ = parse_native(native_batch(make_calls(90)))
    result = IngestService(store, settings, random.Random(3)).ingest(
        DEFAULT_ORG, "sdk-init", "sdk", records
    )
    assert result.accepted == 90
    for workload in store.list_workloads(DEFAULT_ORG):
        traffic = store.workload_traffic(DEFAULT_ORG, workload["id"])
        assert traffic["requests"] == 30
        assert traffic["bodies"] == 5


def test_default_policy_keeps_about_five_percent(default_settings: Settings) -> None:
    store = Store.open(default_settings)
    try:
        records, _ = parse_native(native_batch(make_calls(600)))
        IngestService(store, default_settings).ingest(DEFAULT_ORG, "sdk-init", "sdk", records)
        counts = store.count_requests(DEFAULT_ORG)
        assert counts["requests"] == 600
        assert 0 < counts["bodies"] <= 3 * 10 + 3  # at most ceil(5% of 200) per workload
    finally:
        store.close()


def test_metadata_only_requests_never_store_a_body(store: Store, settings: Settings) -> None:
    batch = native_batch(make_calls(6))
    for item in batch["requests"]:
        item["metadata_only"] = True
    records, _ = parse_native(batch)
    result = IngestService(store, settings).ingest(DEFAULT_ORG, "sdk-init", "sdk", records)
    assert result.accepted == 6 and result.bodies_kept == 0


def test_redelivered_requests_are_not_counted_twice(store: Store, settings: Settings) -> None:
    service = IngestService(store, settings)
    first, _ = parse_native(native_batch(make_calls(9)))
    again, _ = parse_native(native_batch(make_calls(9)))
    service.ingest(DEFAULT_ORG, "sdk-init", "sdk", first)
    result = service.ingest(DEFAULT_ORG, "sdk-init", "sdk", again)
    assert result.accepted == 0 and result.duplicates == 9
