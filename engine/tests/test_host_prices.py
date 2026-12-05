"""Prices depend on where a model runs, and unknown stays unknown."""

from __future__ import annotations

from pathlib import Path

import pytest

from modelsure.config import EndpointSettings, Settings
from modelsure.providers import PriceCatalogue


def _settings(tmp_path: Path, **extra: object) -> Settings:
    return Settings(
        data_dir=tmp_path,
        endpoints=[
            {"name": "bedrock", "base_url": "http://localhost:4001/v1", "host": "bedrock"},
            {"name": "vertex", "base_url": "http://localhost:4002/v1", "cloud": "gcp"},
            {"name": "gpu", "base_url": "http://gpu-box:8000/v1", "kind": "vllm"},
        ],
        **extra,
    )


def test_the_same_model_on_two_hosts_has_two_prices(tmp_path: Path) -> None:
    catalogue = PriceCatalogue.for_settings(_settings(tmp_path))
    on_bedrock = catalogue.lookup("google/gemma-4-26B-A4B-it", endpoint="bedrock")
    on_vertex = catalogue.lookup("google/gemma-4-26B-A4B-it", endpoint="vertex")
    assert (on_bedrock.input_price_per_m, on_bedrock.output_price_per_m) == (0.13, 0.4)
    assert (on_vertex.input_price_per_m, on_vertex.output_price_per_m) == (0.15, 0.6)


def test_a_self_hosted_model_is_unpriced_until_told(tmp_path: Path) -> None:
    catalogue = PriceCatalogue.for_settings(_settings(tmp_path))
    info = catalogue.lookup("gemma4:31b", endpoint="gpu")
    assert not info.priced
    assert info.input_price_per_m is None
    assert "self_hosting" in info.unpriced_hint("gpu")


def test_a_self_hosting_cost_becomes_a_price_per_million_tokens(tmp_path: Path) -> None:
    raw = _settings(tmp_path).model_dump()
    raw["endpoints"][2]["self_hosting"] = {"gpu_usd_per_hour": 3.6, "tokens_per_second": 1000}
    settings = Settings.model_validate(raw)
    info = PriceCatalogue.for_settings(settings).lookup("gemma4:31b", endpoint="gpu")
    # 3.6 USD an hour at 1,000 tokens a second: 3.6 × 1,000,000 / 3,600,000 = 1 USD per million.
    assert (info.input_price_per_m, info.output_price_per_m, info.source) == (
        1.0,
        1.0,
        "self_hosting",
    )


def test_a_price_for_one_endpoint_only(tmp_path: Path) -> None:
    settings = _settings(tmp_path, prices={"gemma4:31b@gpu": {"input": 0.05, "output": 0.05}})
    catalogue = PriceCatalogue.for_settings(settings)
    assert catalogue.lookup("gemma4:31b", endpoint="gpu").input_price_per_m == 0.05
    assert catalogue.lookup("gemma4:31b", endpoint="bedrock").input_price_per_m != 0.05


def test_a_negotiated_discount_comes_off_list_prices(tmp_path: Path) -> None:
    settings = _settings(tmp_path, cost={"provider_discounts_pct": {"bedrock": 10}})
    info = PriceCatalogue.for_settings(settings).lookup(
        "google/gemma-4-26B-A4B-it", endpoint="bedrock"
    )
    assert info.input_price_per_m == pytest.approx(0.117)


def _hosts(tmp_path: Path) -> PriceCatalogue:
    return PriceCatalogue.for_settings(
        Settings(
            data_dir=tmp_path,
            endpoints=[
                {"name": "fw", "base_url": "https://api.fireworks.ai/inference/v1",
                 "kind": "fireworks"},
                {"name": "or", "base_url": "https://openrouter.ai/api/v1", "kind": "openrouter"},
                {"name": "groq", "base_url": "https://api.groq.com/openai/v1", "kind": "groq"},
                {"name": "gpu", "base_url": "http://gpu-box:8000/v1", "kind": "vllm"},
                {"name": "gateway", "base_url": "http://localhost:4000/v1", "kind": "litellm"},
            ],
        )
    )  # fmt: skip


@pytest.mark.parametrize("endpoint", ["fw", "or", "gpu", "gateway"])
def test_a_host_without_a_price_in_the_feed_is_unknown_never_another_hosts(
    tmp_path: Path, endpoint: str
) -> None:
    # The feed prices Qwen 4 35B-A3B only on Alibaba's own API.
    info = _hosts(tmp_path).lookup("Qwen/Qwen4-35B-A3B", endpoint=endpoint)
    assert (info.input_price_per_m, info.output_price_per_m, info.source) == (
        None,
        None,
        "unknown",
    )


def test_the_hint_names_the_host_that_has_no_price(tmp_path: Path) -> None:
    info = _hosts(tmp_path).lookup("google/gemma-4-31B-it", endpoint="fw")
    assert info.unpriced_hint("fw") == (
        "The model feed has no Fireworks price for google/gemma-4-31B-it, and another host's "
        "price would be wrong. Add one for 'google/gemma-4-31B-it@fw' under 'prices:' in "
        "modelsure.yaml (USD per million tokens), or pass --input-price and --output-price."
    )


def test_a_host_with_its_own_price_gets_it(tmp_path: Path) -> None:
    info = _hosts(tmp_path).lookup("Qwen/Qwen3.8-27B", endpoint="groq")
    assert (info.input_price_per_m, info.output_price_per_m, info.host) == (0.8, 4.0, "groq")


def test_through_a_gateway_the_prefix_says_where_it_is_billed(tmp_path: Path) -> None:
    catalogue = _hosts(tmp_path)
    on_vertex = catalogue.lookup("vertex_ai/gemma-4-26b-it", endpoint="gateway")
    assert (on_vertex.input_price_per_m, on_vertex.host) == (0.15, "vertex")
    on_groq = catalogue.lookup("groq/qwen/qwen3.8-27b", endpoint="gateway")
    assert (on_groq.input_price_per_m, on_groq.host) == (0.8, "groq")
    unprefixed = catalogue.lookup("gemma-4-26b", endpoint="gateway")
    assert not unprefixed.priced and unprefixed.host is None


def test_gemini_on_vertex_is_priced_at_googles_own_list_price(tmp_path: Path) -> None:
    catalogue = _hosts(tmp_path)
    assert catalogue.lookup("gemini-3.6-flash", host="vertex").input_price_per_m == 0.75
    assert catalogue.lookup("gemini-3.6-flash", host="bedrock").input_price_per_m is None


def test_an_open_weight_model_on_its_makers_cloud_is_not_given_the_makers_price() -> None:
    catalogue = PriceCatalogue(use_feed=True)
    gateway = EndpointSettings(name="gateway", base_url="http://proxy:4000/v1", kind="litellm")
    gemma = catalogue.lookup("vertex_ai/gemma-4-31b-it", endpoint=gateway)
    assert gemma.host == "vertex" and not gemma.priced
    assert "has no Vertex AI price" in gemma.unpriced_hint("gateway")


def test_a_bare_name_on_a_gateway_says_how_to_name_its_host() -> None:
    catalogue = PriceCatalogue(use_feed=True)
    gateway = EndpointSettings(name="gateway", base_url="http://proxy:4000/v1", kind="litellm")
    bare = catalogue.lookup("gemma-4-26b-a4b-it", endpoint=gateway)
    assert not bare.priced
    hint = bare.unpriced_hint("gateway", gateway=True, flags="--price MODEL=IN/OUT")
    assert "'deployments:'" in hint and "vertex_ai/gemma-4-26b-a4b-it" in hint
    assert hint.endswith("or pass --price MODEL=IN/OUT.")
    mapped = EndpointSettings(
        name="gateway",
        base_url="http://proxy:4000/v1",
        kind="litellm",
        deployments={"gemma-4-26b-a4b-it": "vertex_ai/gemma-4-26b-a4b-it"},
    )
    priced = catalogue.lookup("gemma-4-26b-a4b-it", endpoint=mapped)
    assert priced.host == "vertex" and priced.priced


def test_a_closed_model_on_a_gateway_costs_its_makers_list_price() -> None:
    # GPT, Claude and Gemini cost the same wherever a gateway sends them; an open-weight model
    # does not, so without a host prefix it stays unknown.
    catalogue = PriceCatalogue(use_feed=True)
    gateway = EndpointSettings(name="gateway", base_url="http://proxy:4000/v1", kind="litellm")
    gemini = catalogue.lookup("gemini-3.6-flash", endpoint=gateway)
    assert gemini.priced and gemini.source == "feed"
    assert not catalogue.lookup("qwen4-35b-a3b", endpoint=gateway).priced
    mapped = gateway.model_copy(
        update={"deployments": {"qwen4-35b-a3b": "dashscope/qwen4-35b-a3b"}}
    )
    assert catalogue.lookup("qwen4-35b-a3b", endpoint=mapped).priced
