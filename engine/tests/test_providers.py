"""The OpenAI-compatible client against the fake endpoint, and the price catalogue."""

from __future__ import annotations

import httpx
import pytest

from fakes import FakeOpenAI
from modelsure.providers import ChatRequest, OpenAICompatClient, PriceCatalogue, ProviderError
from modelsure.providers.openai_compat import retry_after_seconds
from modelsure.providers.prices import bare_model_id, guess_provider

MESSAGES = [
    {"role": "system", "content": "Reply in JSON."},
    {"role": "user", "content": "my card was charged twice"},
]


async def no_wait(_: float) -> None:
    return None


async def test_plain_call_reports_usage_and_time(fake_openai: FakeOpenAI) -> None:
    async with OpenAICompatClient(fake_openai.base_url) as client:
        result = await client.chat(ChatRequest(model="fake-same", messages=MESSAGES))
    assert result.content is not None and result.content.startswith("{")
    assert result.usage.input_tokens == 8
    assert result.usage.output_tokens > 0
    assert result.total_ms > 0 and result.first_token_ms is None


async def test_streaming_measures_time_to_first_token(fake_openai: FakeOpenAI) -> None:
    async with OpenAICompatClient(fake_openai.base_url) as client:
        result = await client.chat(ChatRequest(model="fake-slow", messages=MESSAGES, stream=True))
    assert result.first_token_ms is not None and result.first_token_ms >= 50
    assert result.total_ms >= result.first_token_ms
    assert result.usage.output_tokens > 0


async def test_streamed_tool_calls_are_assembled(fake_openai: FakeOpenAI) -> None:
    tools = [
        {"name": "lookup_order", "description": "", "parameters": {"properties": {"order_id": {}}}}
    ]
    async with OpenAICompatClient(fake_openai.base_url) as client:
        result = await client.chat(
            ChatRequest(model="fake-same", messages=MESSAGES, tools=tools, stream=True)
        )
    assert result.tool_calls and result.tool_calls[0]["name"] == "lookup_order"
    assert result.first_token_ms is not None


async def test_rate_limits_are_retried_after_the_advertised_wait(fake_openai: FakeOpenAI) -> None:
    waits: list[float] = []

    async def record(seconds: float) -> None:
        waits.append(seconds)

    async with OpenAICompatClient(fake_openai.base_url, sleep=record) as client:
        result = await client.chat(ChatRequest(model="fake-limited", messages=MESSAGES))
    assert result.content
    assert result.attempts >= 2
    assert waits and all(w == 0 for w in waits)


async def test_unknown_model_fails_at_once_with_a_hint(fake_openai: FakeOpenAI) -> None:
    async with OpenAICompatClient(fake_openai.base_url, sleep=no_wait) as client:
        with pytest.raises(ProviderError, match="Check the model name") as error:
            await client.chat(ChatRequest(model="no-such-model", messages=MESSAGES))
    assert error.value.status == 404 and not error.value.retryable


async def test_gives_up_after_max_retries() -> None:
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(503, json={"error": {"message": "overloaded"}})

    client = OpenAICompatClient(
        "http://test/v1", max_retries=2, sleep=no_wait, transport=httpx.MockTransport(handler)
    )
    with pytest.raises(ProviderError, match="gave up after 3 attempts") as error:
        await client.chat(ChatRequest(model="m", messages=MESSAGES))
    await client.aclose()
    assert calls == 3 and error.value.retryable


def test_retry_after_forms() -> None:
    assert retry_after_seconds(httpx.Headers({"retry-after": "3"})) == 3
    assert retry_after_seconds(httpx.Headers({"retry-after": "9999"})) == 120
    assert retry_after_seconds(httpx.Headers({"x-ratelimit-reset-requests": "1.5s"})) == 1.5
    assert retry_after_seconds(httpx.Headers({})) is None


def test_catalogue_prices_and_makers() -> None:
    catalogue = PriceCatalogue(use_feed=False)
    known = catalogue.lookup("gpt-4o-mini-2024-07-18")
    assert known.priced and known.provider == "openai" and known.source == "bundled"
    assert catalogue.lookup("openai/gpt-5-mini").input_price_per_m == 0.25
    unknown = catalogue.lookup("my-finetune")
    assert not unknown.priced and unknown.cost(1000, 1000) == 0.0
    assert guess_provider("bedrock/us.anthropic.claude-x") == "anthropic"
    assert bare_model_id("vertex_ai/gemini-3.6-flash") == "gemini-3.6-flash"


def test_configured_prices_win() -> None:
    from modelsure.config import PriceOverride

    catalogue = PriceCatalogue({"gpt-5-mini": PriceOverride(input=0.1, output=0.2)}, use_feed=False)
    info = catalogue.lookup("gpt-5-mini")
    assert (info.input_price_per_m, info.output_price_per_m, info.source) == (0.1, 0.2, "config")


def test_feed_is_used_when_available() -> None:
    info = PriceCatalogue().lookup("gpt-4o-mini")
    assert info.source == "feed" and info.priced
