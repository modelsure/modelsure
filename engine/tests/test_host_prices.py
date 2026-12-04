"""Prices depend on where a model runs, and unknown stays unknown."""

from __future__ import annotations

from pathlib import Path

import pytest

from modelsure.config import Settings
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
