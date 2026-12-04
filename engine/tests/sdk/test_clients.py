"""Calls through the real OpenAI and Anthropic clients arrive at ModelSure in the native format."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

import anthropic
import openai
import pytest

from modelsure import sdk

from .servers import Ingest

WEATHER_TOOL: Any = {
    "type": "function",
    "function": {
        "name": "get_weather",
        "parameters": {"type": "object", "properties": {"city": {"type": "string"}}},
    },
}
CLAUDE_WEATHER_TOOL: Any = {
    "name": "get_weather",
    "input_schema": {"type": "object", "properties": {"city": {"type": "string"}}},
}

Start = Callable[..., sdk.Runtime]


def sent(ingest: Ingest) -> list[dict[str, Any]]:
    assert sdk.flush(timeout_s=5.0)
    return ingest.requests


def openai_client(provider: str) -> openai.OpenAI:
    return openai.OpenAI(api_key="test", base_url=f"{provider}/v1", max_retries=0)


def claude_client(provider: str) -> anthropic.Anthropic:
    return anthropic.Anthropic(api_key="test", base_url=provider, max_retries=0)


def test_chat_completion_payload(ingest: Ingest, provider: str, start: Start) -> None:
    start(workload="support-triage", tags={"service": "billing"})
    reply = openai_client(provider).chat.completions.create(
        model="gpt-test",
        messages=[
            {"role": "system", "content": "Be brief."},
            {"role": "user", "content": "Hi, I am ada@example.com"},
        ],
    )
    assert reply.choices[0].message.content == "Hello there"

    [request] = sent(ingest)
    assert ingest.headers[0]["Authorization"] == "Bearer ms_test_key"
    assert ingest.headers[0]["Content-Encoding"] == "gzip"
    assert request["model"] == "gpt-test-2026-01-01"
    assert request["provider"] == "openai"
    assert request["workload"] == "support-triage"
    assert request["tags"] == {"service": "billing"}
    assert request["messages"][1] == {"role": "user", "content": "Hi, I am [redacted:email]"}
    assert request["response"] == {"content": "Hello there"}
    assert request["usage"] == {"input_tokens": 12, "output_tokens": 5, "cached_tokens": 4}
    assert request["latency"]["total_ms"] > 0
    assert "metadata_only" not in request
    assert "streaming" not in request
    assert set(request) >= {"id", "ts"}


def test_tool_calls_are_kept(ingest: Ingest, provider: str, start: Start) -> None:
    start()
    openai_client(provider).chat.completions.create(
        model="gpt-test", messages=[{"role": "user", "content": "Weather?"}], tools=[WEATHER_TOOL]
    )
    [request] = sent(ingest)
    assert request["tools"] == [WEATHER_TOOL]
    assert request["response"]["tool_calls"] == [
        {"id": "call_1", "name": "get_weather", "arguments": '{"city":"Paris"}'}
    ]


def test_streamed_chat_records_first_token_and_rebuilds_the_answer(
    ingest: Ingest, provider: str, start: Start
) -> None:
    start()
    stream = openai_client(provider).chat.completions.create(
        model="gpt-test",
        messages=[{"role": "user", "content": "Hi"}],
        stream=True,
        stream_options={"include_usage": True},
    )
    text = "".join(chunk.choices[0].delta.content or "" for chunk in stream if chunk.choices)
    assert text == "Hello"

    [request] = sent(ingest)
    assert request["streaming"] is True
    assert request["response"] == {"content": "Hello"}
    assert request["usage"]["output_tokens"] == 5
    assert 0 < request["latency"]["first_token_ms"] <= request["latency"]["total_ms"]


def test_streamed_tool_call_arguments_are_joined(
    ingest: Ingest, provider: str, start: Start
) -> None:
    start()
    with openai_client(provider).chat.completions.create(
        model="gpt-test",
        messages=[{"role": "user", "content": "Weather?"}],
        tools=[WEATHER_TOOL],
        stream=True,
    ) as stream:
        for _ in stream:
            pass
    [request] = sent(ingest)
    assert request["response"]["tool_calls"] == [
        {"id": "call_1", "name": "get_weather", "arguments": '{"city":"Paris"}'}
    ]


def test_a_stream_closed_early_is_tagged(ingest: Ingest, provider: str, start: Start) -> None:
    start()
    stream = openai_client(provider).chat.completions.create(
        model="gpt-test", messages=[{"role": "user", "content": "Hi"}], stream=True
    )
    next(iter(stream))
    stream.close()
    [request] = sent(ingest)
    assert request["tags"]["modelsure.stream"] == "stopped-early"


def test_async_chat_and_stream(ingest: Ingest, provider: str, start: Start) -> None:
    start()

    async def main() -> str:
        client = openai.AsyncOpenAI(api_key="test", base_url=f"{provider}/v1", max_retries=0)
        await client.chat.completions.create(
            model="gpt-test", messages=[{"role": "user", "content": "Hi"}]
        )
        stream = await client.chat.completions.create(
            model="gpt-test", messages=[{"role": "user", "content": "Hi"}], stream=True
        )
        return "".join(
            [chunk.choices[0].delta.content or "" async for chunk in stream if chunk.choices]
        )

    assert asyncio.run(main()) == "Hello"
    plain, streamed = sent(ingest)
    assert plain["response"]["content"] == "Hello there"
    assert streamed["response"]["content"] == "Hello"
    assert streamed["streaming"] is True


def test_responses_api(ingest: Ingest, provider: str, start: Start) -> None:
    start()
    client = openai_client(provider)
    assert (
        client.responses.create(
            model="gpt-test", instructions="Answer in French.", input="Hello"
        ).output_text
        == "Bonjour"
    )
    for _ in client.responses.create(model="gpt-test", input="Hello", stream=True):
        pass
    plain, streamed = sent(ingest)
    assert plain["messages"] == [
        {"role": "system", "content": "Answer in French."},
        {"role": "user", "content": "Hello"},
    ]
    assert plain["response"] == {"content": "Bonjour"}
    assert plain["usage"] == {"input_tokens": 9, "output_tokens": 2, "cached_tokens": 0}
    assert streamed["response"] == {"content": "Bonjour"}
    assert streamed["latency"]["first_token_ms"] > 0


def test_anthropic_messages(ingest: Ingest, provider: str, start: Start) -> None:
    start()
    claude_client(provider).messages.create(
        model="claude-test",
        max_tokens=100,
        system="You are terse.",
        messages=[{"role": "user", "content": "Weather in Paris?"}],
        tools=[CLAUDE_WEATHER_TOOL],
    )
    [request] = sent(ingest)
    assert request["provider"] == "anthropic"
    assert request["model"] == "claude-test-20260101"
    assert request["messages"][0] == {"role": "system", "content": "You are terse."}
    assert request["response"] == {
        "content": "Hi from Claude",
        "tool_calls": [{"id": "toolu_1", "name": "get_weather", "arguments": '{"city":"Paris"}'}],
    }
    # Cache reads count as input, and are reported as the cached part.
    assert request["usage"] == {"input_tokens": 120, "output_tokens": 6, "cached_tokens": 100}


def test_anthropic_raw_stream_and_stream_helper(
    ingest: Ingest, provider: str, start: Start
) -> None:
    start()
    client = claude_client(provider)
    for _ in client.messages.create(
        model="claude-test",
        max_tokens=100,
        messages=[{"role": "user", "content": "Hi"}],
        stream=True,
    ):
        pass
    with client.messages.stream(
        model="claude-test",
        max_tokens=100,
        messages=[{"role": "user", "content": "Hi"}],
        tools=[CLAUDE_WEATHER_TOOL],
    ) as stream:
        assert stream.get_final_text() == "Hi from Claude"

    raw, helper = sent(ingest)
    assert raw["response"] == {"content": "Hi from Claude"}
    assert raw["usage"]["output_tokens"] == 6
    assert raw["streaming"] is True
    assert helper["response"]["tool_calls"] == [
        {"id": "toolu_1", "name": "get_weather", "arguments": '{"city":"Paris"}'}
    ]
    assert helper["latency"]["first_token_ms"] > 0
    assert "modelsure.stream" not in helper["tags"]


def test_async_anthropic_stream_helper(ingest: Ingest, provider: str, start: Start) -> None:
    start()

    async def main() -> str:
        client = anthropic.AsyncAnthropic(api_key="test", base_url=provider, max_retries=0)
        async with client.messages.stream(
            model="claude-test", max_tokens=100, messages=[{"role": "user", "content": "Hi"}]
        ) as stream:
            return await stream.get_final_text()

    assert asyncio.run(main()) == "Hi from Claude"
    [request] = sent(ingest)
    assert request["response"] == {"content": "Hi from Claude"}


def test_wrap_without_patching_classes(ingest: Ingest, provider: str, start: Start) -> None:
    start(instrument_clients=False)
    unwrapped = openai_client(provider)
    unwrapped.chat.completions.create(
        model="gpt-test", messages=[{"role": "user", "content": "not captured"}]
    )
    wrapped = sdk.wrap(openai_client(provider))
    wrapped.chat.completions.create(
        model="gpt-test", messages=[{"role": "user", "content": "captured"}]
    )
    [request] = sent(ingest)
    assert request["messages"] == [{"role": "user", "content": "captured"}]


def test_wrap_and_patched_classes_capture_once(ingest: Ingest, provider: str, start: Start) -> None:
    start()
    client = sdk.wrap(sdk.wrap(openai_client(provider)))
    client.chat.completions.create(model="gpt-test", messages=[{"role": "user", "content": "Hi"}])
    assert len(sent(ingest)) == 1


def test_workload_from_context_and_from_openai_metadata(
    ingest: Ingest, provider: str, start: Start
) -> None:
    start(workload="default-name")
    client = openai_client(provider)
    with sdk.workload("from-context"):
        client.chat.completions.create(
            model="gpt-test", messages=[{"role": "user", "content": "Hi"}]
        )
    client.chat.completions.create(
        model="gpt-test",
        messages=[{"role": "user", "content": "Hi"}],
        store=True,
        metadata={"workload": "from-call"},
    )
    client.chat.completions.create(model="gpt-test", messages=[{"role": "user", "content": "Hi"}])
    assert [r["workload"] for r in sent(ingest)] == ["from-context", "from-call", "default-name"]


def test_disabled_sdk_captures_nothing(ingest: Ingest, provider: str) -> None:
    assert sdk.init(endpoint=ingest.url, enabled=False) is None
    openai_client(provider).chat.completions.create(
        model="gpt-test", messages=[{"role": "user", "content": "Hi"}]
    )
    assert sent(ingest) == []


def test_client_errors_pass_through_untouched(ingest: Ingest, provider: str, start: Start) -> None:
    start()
    client = openai.OpenAI(api_key="test", base_url=f"{provider}/missing", max_retries=0)
    with pytest.raises(openai.NotFoundError):
        client.chat.completions.create(
            model="gpt-test", messages=[{"role": "user", "content": "Hi"}]
        )
    assert sent(ingest) == []


def test_wrap_can_name_the_workload_for_a_client(
    ingest: Ingest, provider: str, start: Start
) -> None:
    start()
    client = sdk.wrap(openai_client(provider), workload="from-client")
    client.chat.completions.create(model="gpt-test", messages=[{"role": "user", "content": "Hi"}])
    [request] = sent(ingest)
    assert request["workload"] == "from-client"
