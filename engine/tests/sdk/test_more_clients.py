"""Google Gen AI and Bedrock capture, the edge fingerprint, warnings, status and LangChain spans."""

from __future__ import annotations

import io
import json
import logging
import socket
import sys
import types
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import boto3
import openai
import pytest
from botocore.response import StreamingBody
from botocore.stub import Stubber
from opentelemetry import trace
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from modelsure import sdk
from modelsure.ingest.grouping import prompt_fingerprint
from modelsure.sdk.instrument import instrument, uninstrument
from modelsure.sdk.record import workload_fingerprint

from .servers import FAST, Ingest
from .test_otel import apm  # noqa: F401  (fixture)

Start = Callable[..., sdk.Runtime]
VECTORS = Path(__file__).parents[3] / "sdk" / "test-vectors" / "fingerprint.json"


@pytest.mark.parametrize(
    "vector", json.loads(VECTORS.read_text())["vectors"], ids=lambda v: v["name"]
)
def test_fingerprint_vectors(vector: dict[str, Any]) -> None:
    assert prompt_fingerprint(vector["system"], vector["tools"]) == vector["expected"]
    tools = [{"type": "function", "function": {"name": n}} for n in vector["tools"]]
    assert workload_fingerprint(vector["system"], tools) == vector["expected"]


def test_metadata_only_calls_carry_the_fingerprint(
    ingest: Ingest, provider: str, start: Start
) -> None:
    start(sample=0.0)
    client = openai.OpenAI(api_key="test", base_url=f"{provider}/v1", max_retries=0)
    client.chat.completions.create(
        model="gpt-test",
        messages=[{"role": "system", "content": "Sort tickets."}, {"role": "user", "content": "x"}],
    )
    assert sdk.flush()
    [request] = ingest.requests
    assert request["fingerprint"] == prompt_fingerprint("Sort tickets.", [])
    assert request["edge_sampled"] is True
    assert "Sort tickets" not in json.dumps(ingest.batches)


# ---- Google Gen AI: a stand-in module with the same class and method names -----------------


def _part(text: str) -> Any:
    return types.SimpleNamespace(text=text, thought=None, function_call=None)


def _response(text: str, model: str = "gemini-test-001") -> Any:
    return types.SimpleNamespace(
        model_version=model,
        usage_metadata=types.SimpleNamespace(
            prompt_token_count=9,
            candidates_token_count=4,
            cached_content_token_count=None,
            thoughts_token_count=2,
        ),
        candidates=[types.SimpleNamespace(content=types.SimpleNamespace(parts=[_part(text)]))],
    )


@pytest.fixture
def fake_genai(monkeypatch: pytest.MonkeyPatch) -> Iterator[type]:
    class Models:
        def generate_content(self, *, model: str, contents: Any, config: Any = None) -> Any:
            return _response("Bonjour")

        def generate_content_stream(
            self, *, model: str, contents: Any, config: Any = None
        ) -> Iterator[Any]:
            yield _response("Bon")
            yield _response("jour")

    google = types.ModuleType("google")
    google.__path__ = []
    genai = types.ModuleType("google.genai")
    genai.__path__ = []
    models = types.ModuleType("google.genai.models")
    models.Models = Models  # type: ignore[attr-defined]
    models.AsyncModels = type("AsyncModels", (), {})  # type: ignore[attr-defined]
    for module in (google, genai, models):
        monkeypatch.setitem(sys.modules, module.__name__, module)
    instrument_module = sys.modules["modelsure.sdk.instrument"]
    real = instrument_module._installed
    monkeypatch.setattr(
        instrument_module, "_installed", lambda name: name == models.__name__ or real(name)
    )
    yield Models
    uninstrument()


def test_google_genai_calls_and_streams(ingest: Ingest, start: Start, fake_genai: type) -> None:
    start()
    instrument()
    models = fake_genai()
    config = types.SimpleNamespace(
        system_instruction="Answer in French.", labels={"workload": "translate"}, tools=None
    )
    models.generate_content(model="gemini-test", contents="Hello", config=config)
    assert (
        "".join(
            c.candidates[0].content.parts[0].text
            for c in models.generate_content_stream(
                model="gemini-test", contents=["Hello"], config=None
            )
        )
        == "Bonjour"
    )
    assert sdk.flush()
    first, streamed = ingest.requests
    assert first["provider"] == "google"
    assert first["model"] == "gemini-test-001"
    assert first["workload"] == "translate"
    assert first["messages"] == [
        {"role": "system", "content": "Answer in French."},
        {"role": "user", "content": "Hello"},
    ]
    assert first["response"]["content"] == "Bonjour"
    assert first["usage"]["input_tokens"] == 9
    assert first["usage"]["output_tokens"] == 6  # Thinking tokens are billed as output.
    assert streamed["streaming"] is True
    assert streamed["response"]["content"] == "Bonjour"
    assert streamed["latency"]["first_token_ms"] is not None


# ---- Bedrock through boto3, answered by botocore's Stubber --------------------------------


@pytest.fixture
def bedrock() -> Iterator[tuple[Any, Stubber]]:
    client = boto3.client(
        "bedrock-runtime",
        region_name="eu-west-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )
    with Stubber(client) as stub:
        yield client, stub
    uninstrument()


def test_bedrock_converse_is_captured(
    ingest: Ingest, start: Start, bedrock: tuple[Any, Stubber]
) -> None:
    client, stub = bedrock
    start()
    instrument()
    stub.add_response(
        "converse",
        {
            "output": {
                "message": {
                    "role": "assistant",
                    "content": [
                        {"text": "Checking."},
                        {"toolUse": {"toolUseId": "t1", "name": "lookup", "input": {"id": 7}}},
                    ],
                }
            },
            "stopReason": "tool_use",
            "usage": {"inputTokens": 20, "outputTokens": 6, "totalTokens": 26},
            "metrics": {"latencyMs": 120},
        },
    )
    client.converse(
        modelId="anthropic.claude-test",
        system=[{"text": "You look up orders."}],
        messages=[{"role": "user", "content": [{"text": "Where is order 7?"}]}],
        toolConfig={"tools": [{"toolSpec": {"name": "lookup", "inputSchema": {"json": {}}}}]},
    )
    assert sdk.flush()
    [request] = ingest.requests
    assert request["provider"] == "bedrock"
    assert request["model"] == "anthropic.claude-test"
    assert request["messages"] == [
        {"role": "system", "content": "You look up orders."},
        {"role": "user", "content": "Where is order 7?"},
    ]
    assert request["response"]["content"] == "Checking."
    assert request["response"]["tool_calls"][0]["name"] == "lookup"
    assert request["usage"]["input_tokens"] == 20
    assert request["fingerprint"] == prompt_fingerprint("You look up orders.", ["lookup"])


def test_bedrock_invoke_model_is_metadata_only(
    ingest: Ingest, start: Start, bedrock: tuple[Any, Stubber]
) -> None:
    client, stub = bedrock
    start()
    instrument()
    payload = b'{"secret": "never read"}'
    stub.add_response(
        "invoke_model",
        {
            "body": StreamingBody(io.BytesIO(payload), len(payload)),
            "contentType": "application/json",
            "ResponseMetadata": {
                "HTTPHeaders": {
                    "x-amzn-bedrock-input-token-count": "15",
                    "x-amzn-bedrock-output-token-count": "3",
                }
            },
        },
    )
    result = client.invoke_model(modelId="meta.llama-test", body=b'{"prompt": "hi"}')
    assert result["body"].read() == payload  # The app still reads the whole body.
    assert sdk.flush()
    [request] = ingest.requests
    assert request["metadata_only"] is True
    assert request["usage"] == {"input_tokens": 15, "output_tokens": 3}
    assert "never read" not in json.dumps(ingest.batches)


def test_other_aws_services_are_left_alone(ingest: Ingest, start: Start) -> None:
    start()
    instrument()
    try:
        client = boto3.client(
            "sts", region_name="eu-west-1", aws_access_key_id="x", aws_secret_access_key="x"
        )
        with Stubber(client) as stub:
            stub.add_response("get_caller_identity", {"Account": "123456789012"})
            client.get_caller_identity()
        assert sdk.flush()
        assert ingest.requests == []
    finally:
        uninstrument()


# ---- what the app hears when calls are lost ------------------------------------------------


def _closed_port() -> str:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return f"http://127.0.0.1:{s.getsockname()[1]}"


def test_one_warning_on_the_first_drop_and_status_says_why(
    provider: str, caplog: pytest.LogCaptureFixture
) -> None:
    sdk.init(endpoint=_closed_port(), api_key="k", sample=1.0, transport=FAST)
    client = openai.OpenAI(api_key="test", base_url=f"{provider}/v1", max_retries=0)
    with caplog.at_level(logging.WARNING, logger="modelsure"):
        for _ in range(3):
            client.chat.completions.create(
                model="gpt-test", messages=[{"role": "user", "content": "hi"}]
            )
            sdk.flush(2.0)
    warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
    assert len(warnings) == 1
    status = sdk.status()
    assert status is not None
    assert status.dropped == 3
    assert status.sent == 0
    assert status.last_error and "127.0.0.1" in status.last_error


def test_status_counts_what_was_sent(ingest: Ingest, provider: str, start: Start) -> None:
    start()
    client = openai.OpenAI(api_key="test", base_url=f"{provider}/v1", max_retries=0)
    client.chat.completions.create(model="gpt-test", messages=[{"role": "user", "content": "x"}])
    assert sdk.flush()
    status = sdk.status()
    assert status is not None
    assert (status.sent, status.dropped, status.last_error) == (1, 0, None)


# ---- LangChain / LangGraph spans name the workload of a client call inside them -------------


def test_workflow_spans_name_the_client_call_once(
    apm: InMemorySpanExporter,  # noqa: F811
    ingest: Ingest,
    provider: str,
    start: Start,
) -> None:
    start()
    client = openai.OpenAI(api_key="test", base_url=f"{provider}/v1", max_retries=0)
    tracer = trace.get_tracer("langchain-test")
    with (
        tracer.start_as_current_span(
            "support.workflow", attributes={"traceloop.workflow.name": "support"}
        ),
        tracer.start_as_current_span(
            "triage.task",
            attributes={
                "traceloop.association.properties.langgraph_node": "triage",
                "gen_ai.operation.name": "chat",
                "gen_ai.request.model": "gpt-test",
            },
        ),
    ):
        client.chat.completions.create(
            model="gpt-test", messages=[{"role": "user", "content": "x"}]
        )
    assert sdk.flush()
    [request] = ingest.requests  # The model span around the client call is not counted again.
    assert request["workload"] == "support/triage"


def test_with_workload_beats_the_spans(
    apm: InMemorySpanExporter,  # noqa: F811
    ingest: Ingest,
    provider: str,
    start: Start,
) -> None:
    start()
    client = openai.OpenAI(api_key="test", base_url=f"{provider}/v1", max_retries=0)
    tracer = trace.get_tracer("langchain-test")
    span = tracer.start_as_current_span("run", attributes={"traceloop.workflow.name": "support"})
    with span, sdk.workload("billing"):
        client.chat.completions.create(
            model="gpt-test", messages=[{"role": "user", "content": "x"}]
        )
    assert sdk.flush()
    [request] = ingest.requests
    assert request["workload"] == "billing"
