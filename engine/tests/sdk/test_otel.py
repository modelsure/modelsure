"""With OpenTelemetry already set up, ModelSure adds one processor and leaves the rest alone."""

from __future__ import annotations

import json
import os
from collections.abc import Callable, Iterator
from typing import Any

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.util._once import Once

from modelsure import sdk

from .servers import Ingest

Start = Callable[..., sdk.Runtime]


def _reset_global_provider() -> None:
    # OpenTelemetry allows setting the global provider once per process; tests need a clean slate.
    trace._TRACER_PROVIDER = None
    trace._TRACER_PROVIDER_SET_ONCE = Once()


@pytest.fixture
def apm() -> Iterator[InMemorySpanExporter]:
    """The app's own tracing: a provider exporting to an in-memory stand-in for an APM vendor."""
    _reset_global_provider()
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    trace.set_tracer_provider(provider)
    yield exporter
    _reset_global_provider()


def chat_span(**extra: Any) -> None:
    attributes: dict[str, Any] = {
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": "gcp.gemini",
        "gen_ai.request.model": "gemini-test",
        "gen_ai.response.model": "gemini-test-001",
        "gen_ai.usage.input_tokens": 30,
        "gen_ai.usage.output_tokens": 7,
        "gen_ai.system_instructions": json.dumps([{"type": "text", "content": "Be kind."}]),
        "gen_ai.input.messages": json.dumps(
            [
                {
                    "role": "user",
                    "parts": [
                        {
                            "type": "text",
                            "content": "My key is sk-proj-EXAMPLEnotARealKey0000000000",
                        }
                    ],
                }
            ]
        ),
        "gen_ai.output.messages": json.dumps(
            [
                {
                    "role": "assistant",
                    "parts": [
                        {"type": "text", "content": "Please rotate it."},
                        {
                            "type": "tool_call",
                            "id": "c1",
                            "name": "rotate_key",
                            "arguments": {"now": True},
                        },
                    ],
                }
            ]
        ),
        **extra,
    }
    with trace.get_tracer("my-app").start_as_current_span(
        "chat gemini-test", attributes=attributes
    ):
        pass


def test_the_existing_exporter_and_variables_are_untouched(
    apm: InMemorySpanExporter, ingest: Ingest, start: Start, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "https://apm.example.test")
    provider = trace.get_tracer_provider()
    start()
    assert trace.get_tracer_provider() is provider
    assert os.environ["OTEL_EXPORTER_OTLP_ENDPOINT"] == "https://apm.example.test"

    chat_span()
    with trace.get_tracer("my-app").start_as_current_span("db.query"):
        pass

    assert [s.name for s in apm.get_finished_spans()] == ["chat gemini-test", "db.query"]
    assert sdk.flush()
    [request] = ingest.requests
    assert request["model"] == "gemini-test-001"
    assert request["provider"] == "gcp.gemini"
    assert request["messages"] == [
        {"role": "system", "content": "Be kind."},
        {"role": "user", "content": "My key is [redacted:key]"},
    ]
    assert request["response"] == {
        "content": "Please rotate it.",
        "tool_calls": [{"id": "c1", "name": "rotate_key", "arguments": '{"now":true}'}],
    }
    assert request["usage"] == {"input_tokens": 30, "output_tokens": 7}


def test_init_twice_adds_one_processor(
    apm: InMemorySpanExporter, ingest: Ingest, start: Start
) -> None:
    start()
    start()
    chat_span()
    assert sdk.flush()
    assert len(ingest.requests) == 1


def test_openllmetry_style_attributes(
    apm: InMemorySpanExporter, ingest: Ingest, start: Start
) -> None:
    start()
    attributes: dict[str, Any] = {
        "gen_ai.system": "Mistral",
        "gen_ai.request.model": "mistral-test",
        "gen_ai.usage.prompt_tokens": 11,
        "gen_ai.usage.completion_tokens": 3,
        "gen_ai.prompt.0.role": "system",
        "gen_ai.prompt.0.content": "Be terse.",
        "gen_ai.prompt.1.role": "user",
        "gen_ai.prompt.1.content": "Hi",
        "gen_ai.completion.0.role": "assistant",
        "gen_ai.completion.0.content": "Hello",
        "modelsure.workload": "greeter",
    }
    with trace.get_tracer("traceloop").start_as_current_span("mistral.chat", attributes=attributes):
        pass
    assert sdk.flush()
    [request] = ingest.requests
    assert request["workload"] == "greeter"
    assert request["messages"] == [
        {"role": "system", "content": "Be terse."},
        {"role": "user", "content": "Hi"},
    ]
    assert request["response"] == {"content": "Hello"}
    assert request["usage"] == {"input_tokens": 11, "output_tokens": 3}


def test_spans_that_are_not_model_calls_are_ignored(
    apm: InMemorySpanExporter, ingest: Ingest, start: Start
) -> None:
    start()
    chat_span(**{"gen_ai.operation.name": "embeddings"})
    with trace.get_tracer("my-app").start_as_current_span("http.request"):
        pass
    assert sdk.flush()
    assert ingest.requests == []


def test_spans_for_patched_clients_are_not_sent_twice(
    apm: InMemorySpanExporter, ingest: Ingest, start: Start
) -> None:
    start()  # Patches the installed OpenAI and Anthropic clients.
    chat_span(**{"gen_ai.provider.name": "openai"})
    assert sdk.flush()
    assert ingest.requests == []


def test_sampled_out_spans_keep_metadata_only(
    apm: InMemorySpanExporter, ingest: Ingest, start: Start
) -> None:
    start(sample=0.0)
    chat_span()
    assert sdk.flush()
    [request] = ingest.requests
    assert request["metadata_only"] is True
    assert "messages" not in request
    assert request["response"] == {"tool_calls": [{"name": "rotate_key"}]}


def test_no_provider_is_created_unless_asked(ingest: Ingest, start: Start) -> None:
    _reset_global_provider()
    try:
        start()
        assert not isinstance(trace.get_tracer_provider(), TracerProvider)
        start(set_tracer_provider=True)
        assert isinstance(trace.get_tracer_provider(), TracerProvider)
    finally:
        _reset_global_provider()


def test_an_agent_name_on_an_ancestor_names_the_workload(
    apm: InMemorySpanExporter, ingest: Ingest, start: Start
) -> None:
    start()
    tracer = trace.get_tracer("agents")
    with (
        tracer.start_as_current_span("invoke_agent", attributes={"gen_ai.agent.name": "greeter"}),
        tracer.start_as_current_span("step 1"),
    ):
        chat_span()
    assert sdk.flush()
    [request] = ingest.requests
    assert request["workload"] == "greeter"
