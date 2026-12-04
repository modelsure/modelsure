from __future__ import annotations

from pathlib import Path

import pytest

from modelsure.audit.migrate import (
    MigrateError,
    cost_line,
    estimate_cost,
    plan_migration,
    suggest_candidates,
)
from modelsure.feed import Feed

from .conftest import TODAY, traffic

PROMPT = "You sort support tickets into billing, bug or other."


def test_suggestions_lead_with_the_providers_named_replacement(feed: Feed) -> None:
    picks = suggest_candidates(feed, "gpt-4.1-mini-2025-04-14")
    assert picks[0].model == "gpt-6-luna"
    assert picks[0].reason == "named replacement"
    assert [c.reason for c in picks] == ["named replacement", "cheaper", "open weight"]
    assert len({c.model for c in picks}) == 3


def test_suggestions_never_include_a_model_with_a_retirement_date(feed: Feed) -> None:
    for name in ("gpt-4o", "gemini-3.6-flash", "claude-opus-4-5-20251101"):
        for pick in suggest_candidates(feed, name):
            model = feed.find(pick.model)
            assert model is not None
            assert model.status == "ga"
            assert model.retires_on is None


def test_the_cheaper_pick_is_cheaper(feed: Feed) -> None:
    current = feed.price("gemini-3.6-flash", TODAY)
    cheaper = next(c for c in suggest_candidates(feed, "gemini-3.6-flash") if c.reason == "cheaper")
    price = feed.price(cheaper.model, TODAY)
    assert current is not None
    assert price is not None
    assert (
        3 * price.input_per_m + price.output_per_m < 3 * current.input_per_m + current.output_per_m
    )


def test_an_unknown_model_gets_no_suggestions(feed: Feed) -> None:
    assert suggest_candidates(feed, "our-finetune-v3") == []


def test_the_estimate_prices_every_case_on_every_model(tmp_path: Path, feed: Feed) -> None:
    path = traffic(tmp_path / "t.jsonl", [("gpt-4.1-mini", PROMPT, 1_000_000, 100_000)] * 2)
    plan = plan_migration(
        feed, "gpt-4.1-mini", path, to=["gpt-6-luna", "our-finetune-v3"], today=TODAY
    )
    # gpt-6-luna lists at $0.10 input and $0.50 output per million tokens: 2 x (0.10 + 0.05).
    assert plan.estimate.usd == pytest.approx(0.30)
    assert plan.estimate.unpriced == ("our-finetune-v3",)
    assert cost_line(plan.estimate) == (
        "Estimated cost: about $0.30 (between $0.24 and $0.38) on your keys. "
        "Not counted, no price known: our-finetune-v3."
    )


def test_the_estimate_uses_the_price_on_the_day(tmp_path: Path, feed: Feed) -> None:
    path = traffic(tmp_path / "t.jsonl", [("gpt-4.1-mini", PROMPT, 1_000_000, 0)])
    plan = plan_migration(feed, "gpt-4.1-mini", path, to=["gemini-3.6-flash"], today=TODAY)
    before = estimate_cost(feed, plan.workloads, ["gemini-3.6-flash"], today=TODAY)
    after = estimate_cost(
        feed, plan.workloads, ["gemini-3.6-flash"], today=TODAY.replace(year=2027, month=1)
    )
    assert (before.usd, after.usd) == (pytest.approx(0.75), pytest.approx(1.5))


def test_requests_without_bodies_cannot_be_replayed(tmp_path: Path, feed: Feed) -> None:
    path = tmp_path / "t.jsonl"
    path.write_text(
        '{"model": "gpt-4.1-mini", "metadata_only": true, "usage": {"input_tokens": 9}}\n'
    )
    with pytest.raises(MigrateError, match="have no message bodies"):
        plan_migration(feed, "gpt-4.1-mini", path, today=TODAY)
