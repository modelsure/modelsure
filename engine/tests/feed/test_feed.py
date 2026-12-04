from __future__ import annotations

import datetime as dt

import pytest

from modelsure.feed import Feed, FeedFormatError, Price, load_bundled


@pytest.fixture(scope="module")
def feed() -> Feed:
    return load_bundled()


@pytest.mark.parametrize(
    ("written", "model_id"),
    [
        ("gpt-4o", "gpt-4o"),
        ("GPT-4o-2024-11-20", "gpt-4o"),
        ("openai/gpt-4.1-mini-2025-04-14", "gpt-4.1-mini"),
        ("vertex_ai/gemini-3.6-flash", "gemini-3.6-flash"),
        ("models/gemini-3.6-flash:generateContent", "gemini-3.6-flash"),
        (
            "bedrock/us.anthropic.claude-opus-4-1-20250805-v1:0",
            "anthropic.claude-opus-4-1-20250805-v1:0",
        ),
        ("'gpt-6-luna'", "gpt-6-luna"),
    ],
)
def test_find_accepts_what_people_write(feed: Feed, written: str, model_id: str) -> None:
    model = feed.find(written)
    assert model is not None
    assert model.id == model_id


def test_find_returns_none_for_an_unknown_model(feed: Feed) -> None:
    assert feed.find("our-finetune-v3") is None


def test_price_follows_the_new_year_price_change(feed: Feed) -> None:
    before = feed.price("gemini-3.6-flash", dt.date(2026, 12, 31))
    after = feed.price("gemini-3.6-flash", dt.date(2027, 1, 1))
    assert before == Price(0.75, 3.75, 0.075, batch_discount=None, confirmed=True)
    assert (after.input_per_m, after.output_per_m) == (1.5, 7.5)  # type: ignore[union-attr]
    assert after.cached_input_per_m is None, (
        "the source gives no new cached price, so none is assumed"
    )  # type: ignore[union-attr]


def test_price_is_none_when_unknown(feed: Feed) -> None:
    assert feed.price("our-finetune-v3") is None
    assert feed.price("gpt-5-pro") is None, "known to the feed, but without a price"


def test_cost_charges_cached_tokens_at_the_cached_price() -> None:
    price = Price(input_per_m=2.0, output_per_m=10.0, cached_input_per_m=0.5)
    assert price.cost(1_000_000, 100_000) == pytest.approx(3.0)
    assert price.cost(1_000_000, 100_000, cached_tokens=500_000) == pytest.approx(2.25)
    assert Price(2.0, 10.0).cost(1_000_000, 0, cached_tokens=500_000) == pytest.approx(2.0)


def test_upcoming_lists_the_january_changes(feed: Feed) -> None:
    events = feed.upcoming(within_days=60, today=dt.date(2026, 12, 5))
    january = {(e.kind, e.date.isoformat(), e.model, e.where) for e in events if e.date.month == 1}
    assert ("price_change", "2027-01-01", "gemini-3.6-flash", ("provider_api",)) in january
    assert ("retired", "2027-01-28", "gemini-3.6-flash", ("vertex",)) in january
    for model in ("gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini"):
        assert ("retired", "2027-01-14", model, ("provider_api",)) in january
    assert [e.date for e in events] == sorted(e.date for e in events)
    assert all(dt.date(2026, 12, 5) <= e.date <= dt.date(2027, 2, 3) for e in events)


def test_replacements_are_the_providers_own(feed: Feed) -> None:
    assert feed.replacements("gpt-4.1-mini-2025-04-14") == ["gpt-6-luna"]
    assert feed.replacements("gemini-3.6-flash") == ["gemini-4-hydrogen"]
    assert feed.replacements("our-finetune-v3") == []


def test_events_for_a_model_are_in_date_order(feed: Feed) -> None:
    kinds = [(e.kind, e.date.isoformat()) for e in feed.events_for("gemini-3.6-flash")]
    assert kinds == [
        ("release", "2026-07-21"),
        ("price_change", "2027-01-01"),
        ("retired", "2027-01-28"),
    ]


def test_from_json_refuses_anything_but_feed_v1() -> None:
    with pytest.raises(FeedFormatError, match=r"expected a modelsure\.feed/v1 document"):
        Feed.from_json({"schema": "modelsure.feed/v2"}, origin="network")
    with pytest.raises(FeedFormatError, match="malformed"):
        Feed.from_json({"schema": "modelsure.feed/v1", "as_of": "soon"}, origin="network")
