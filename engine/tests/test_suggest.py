"""One set of suggestion rules for `migrate` and the API."""

from __future__ import annotations

import pytest

from modelsure.config import ConfigError, Settings
from modelsure.feed import Feed, load_bundled
from modelsure.suggest import Rules, key_present, size_b, suggest


@pytest.fixture(scope="module")
def feed() -> Feed:
    return load_bundled()


def test_an_open_weight_model_gets_only_open_weight_suggestions(feed: Feed) -> None:
    picks = suggest(feed, ["gemma4:31b"], limit=5, per_group=2)
    assert picks
    for pick in picks:
        model = feed.find(pick.model)
        assert model is not None and model.open_weight


def test_open_weight_suggestions_stay_close_in_size(feed: Feed) -> None:
    for pick in suggest(feed, ["google/gemma-4-31B-it"], limit=6, per_group=3):
        model = feed.find(pick.model)
        assert model is not None
        size = size_b(model)
        assert size is None or 31 / 2.5 <= size <= 31 * 2.5, pick.model


def test_sizes_are_read_from_the_id() -> None:
    feed = load_bundled()
    sizes = {
        name: size_b(m)
        for name in ("Qwen/Qwen3.6-35B-A3B", "google/gemma-4-E4B-it", "Qwen/Qwen3.8-2.4T-A95B")
        if (m := feed.find(name)) is not None
    }
    assert sizes == {
        "Qwen/Qwen3.6-35B-A3B": 35,
        "google/gemma-4-E4B-it": 4,
        "Qwen/Qwen3.8-2.4T-A95B": 2400,
    }


def test_only_open_weight_rule(feed: Feed) -> None:
    for pick in suggest(feed, ["gpt-4.1-mini"], rules=Rules(open_weight_only=True), limit=5):
        model = feed.find(pick.model)
        assert model is not None and model.open_weight


def test_a_host_rule_keeps_suggestions_on_that_host_and_prices_them_there(feed: Feed) -> None:
    picks = suggest(feed, ["gemini-3.6-flash"], rules=Rules(hosts=frozenset({"vertex"})), limit=5)
    assert picks
    for pick in picks:
        model = feed.find(pick.model)
        assert model is not None and "vertex" in model.hosts
        assert pick.host == "vertex"


def test_self_hosted_suggestions_have_no_price_and_say_so(feed: Feed) -> None:
    picks = suggest(feed, ["gpt-4.1-mini"], rules=Rules(hosts=frozenset({"self_hosted"})))
    assert picks
    for pick in picks:
        assert pick.price is None
        assert pick.group != "cheaper"
        assert "cost unknown" in pick.reason


def test_rules_come_from_settings_and_the_command_line() -> None:
    settings = Settings(
        suggestions={"allowed_hosts": ["vertex", "self_hosted"], "open_weight_only": True}
    )
    rules = Rules.from_settings(settings)
    assert rules == Rules(True, frozenset({"vertex", "self_hosted"}))
    assert Rules.from_settings(settings, host="vertex").hosts == {"vertex"}
    with pytest.raises(ConfigError, match="not one of the hosts allowed"):
        Rules.from_settings(settings, host="bedrock")
    with pytest.raises(ConfigError, match="Unknown host"):
        Rules.from_settings(None, host="moon")


def test_cloud_commitments_narrow_the_hosts_when_asked() -> None:
    settings = Settings(cost={"cloud_commits": ["gcp_cud"], "commitments_only": True})
    assert Rules.from_settings(settings).hosts == {"vertex"}


def test_a_key_is_present_only_for_an_endpoint_whose_key_is_set(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert key_present(Settings(), "gpt-6-luna") is False
    settings = Settings(
        endpoints=[{"name": "gw", "base_url": "http://localhost:4000/v1", "api_key_env": "GW_K"}]
    )
    monkeypatch.delenv("GW_K", raising=False)
    assert key_present(settings, "gpt-6-luna") is False
    monkeypatch.setenv("GW_K", "test")
    assert key_present(settings, "gpt-6-luna") is True
