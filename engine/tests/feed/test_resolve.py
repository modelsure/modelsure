"""One resolver for every command: the names people really write, and where they run."""

from __future__ import annotations

import pytest

from modelsure.feed import Feed, load_bundled
from modelsure.providers import PriceCatalogue


@pytest.fixture(scope="module")
def feed() -> Feed:
    return load_bundled()


@pytest.mark.parametrize(
    ("written", "model_id", "host"),
    [
        ("vertex_ai/gemini-3.6-flash", "gemini-3.6-flash", "vertex"),
        ("Gemma-4-31B-IT", "google/gemma-4-31B-it", None),
        ("gemma4:31b", "google/gemma-4-31B-it", None),
        ("gemma4:26b", "google/gemma-4-26B-A4B-it", None),
        ("hosted_vllm/google/gemma-4-31B-it-AWQ", "google/gemma-4-31B-it", "self_hosted"),
        ("google/gemma-4-31b-it-fp8", "google/gemma-4-31B-it", None),
        ("qwen3.6:35b", "Qwen/Qwen3.6-35B-A3B", None),
        ("Qwen/Qwen4-35B-A3B-Instruct", "Qwen/Qwen4-35B-A3B", None),
        ("ollama/qwen3.8:27b", "Qwen/Qwen3.8-27B", "self_hosted"),
        (
            "bedrock/converse/us.anthropic.claude-opus-4-1-20250805-v1:0",
            "anthropic.claude-opus-4-1-20250805-v1:0",
            "bedrock",
        ),
        ("openai/gpt-oss-120b", "openai/gpt-oss-120b", None),
        ("groq/openai/gpt-oss-120b", "openai/gpt-oss-120b", "groq"),
        ("fireworks_ai/accounts/fireworks/models/gpt-oss-120b", "openai/gpt-oss-120b", "fireworks"),
        ("bedrock/openai.gpt-oss-120b-1:0", "openai/gpt-oss-120b", "bedrock"),
        ("azure/gpt-4o-mini", "gpt-4o-mini", "azure"),
    ],
)
def test_names_people_write(feed: Feed, written: str, model_id: str, host: str | None) -> None:
    found = feed.resolve(written)
    assert found.model is not None, found.problem()
    assert (found.model.id, found.host) == (model_id, host)


def test_a_typo_gets_did_you_mean(feed: Feed) -> None:
    found = feed.resolve("gemni-3.6-flash")
    assert found.model is None
    assert found.suggestions[0] == "gemini-3.6-flash"
    assert "Did you mean gemini-3.6-flash" in found.problem()


def test_an_application_profile_arn_explains_itself(feed: Feed) -> None:
    found = feed.resolve("arn:aws:bedrock:us-east-1:1:application-inference-profile/x")
    assert found.model is None
    assert "get-inference-profile" in found.problem()


def test_prices_use_the_same_resolver(feed: Feed) -> None:
    catalogue = PriceCatalogue(use_feed=True)
    assert catalogue.lookup("gemma4:31b").priced
    # The same model on your own servers has no list price.
    assert not catalogue.lookup("hosted_vllm/google/gemma-4-31B-it-AWQ").priced
