"""A secondary OpenTelemetry span processor that sends model-call spans to ModelSure.

Teams that already trace with OpenTelemetry usually export to Datadog, Grafana, Honeycomb or
Langfuse through `OTEL_EXPORTER_OTLP_ENDPOINT`. Pointing that variable at ModelSure would break
their tracing, so ModelSure never touches it. Instead `modelsure.init()` adds this processor to
the tracer provider the app already has. It sits beside the existing processors, sees every span
as it ends, picks out the GenAI ones, and queues them in ModelSure's own format through the same
sampler, scrubber and sender as the client wrappers. The existing exporter is not touched.

Spans are read in three shapes, newest first: the current GenAI semantic conventions
(`gen_ai.input.messages`, `gen_ai.output.messages`), the indexed attributes OpenLLMetry uses
(`gen_ai.prompt.0.content`), and the older `gen_ai.content.prompt` events. Spans for providers
whose client classes `modelsure.init()` already patched are skipped, so a call is never sent twice.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Mapping
from typing import Any

from opentelemetry.context import Context
from opentelemetry.sdk.trace import ReadableSpan, Span, SpanProcessor

from modelsure.ingest.formats.otlp import join_names, openinference_as_genai, span_names

from . import runtime
from .instrument import patched_providers
from .record import Call, system_text

log = logging.getLogger("modelsure")

_MODEL_OPERATIONS = {"chat", "text_completion", "generate_content", "completion"}
_MAX_OPEN_SPANS = 10_000
_PROVIDER_ALIASES = {
    "openai": "openai",
    "az.ai.openai": "openai",
    "azure.ai.openai": "openai",
    "anthropic": "anthropic",
    "gcp.gen_ai": "google",
    "gcp.gemini": "google",
    "gcp.vertex_ai": "google",
    "gemini": "google",
    "google": "google",
    "aws.bedrock": "bedrock",
    "bedrock": "bedrock",
}


class ModelSureSpanProcessor(SpanProcessor):
    """Add with `provider.add_span_processor(ModelSureSpanProcessor())`, or let `init()` do it.

    A span's workload is `modelsure.workload` on the span; else the LangChain run and LangGraph
    node around it (`traceloop.workflow.name`, `langgraph_node`), as `<run>/<node>`; else
    `gen_ai.agent.name` on an ancestor (agent frameworks set it on the span that wraps the calls).

    A model call the patched clients already recorded is not recorded again from the framework
    span around it: the client marks the span it ran in, and the mark travels up to the parent.
    """

    def __init__(self) -> None:
        self._names: dict[int, dict[str, str]] = {}
        self._claimed: set[int] = set()

    def on_start(self, span: Span, parent_context: Context | None = None) -> None:
        try:
            attrs = dict(span.attributes or {})
            names = dict(self._names.get(span.parent.span_id, {})) if span.parent else {}
            names.update(span_names(attrs))
            agent = attrs.get("gen_ai.agent.name")
            if isinstance(agent, str) and agent:
                names.setdefault("agent", agent)
            own = attrs.get("modelsure.workload")
            if isinstance(own, str) and own:
                names["workload"] = own
            if names and span.context and len(self._names) < _MAX_OPEN_SPANS:
                self._names[span.context.span_id] = names
        except Exception:
            log.debug("modelsure: could not read a span", exc_info=True)

    def workload_for(self, span_id: int) -> str | None:
        """The workload name the spans around `span_id` give, if any."""
        names = self._names.get(span_id) or {}
        return (
            names.get("workload")
            or join_names(names.get("workflow"), names.get("node"))
            or names.get("agent")
        )

    def claim(self, span_id: int) -> None:
        """Note that a patched client recorded a call inside this span."""
        if len(self._claimed) < _MAX_OPEN_SPANS:
            self._claimed.add(span_id)

    def on_end(self, span: ReadableSpan) -> None:
        span_id = span.context.span_id if span.context else None
        inherited = None
        claimed = False
        if span_id is not None:
            inherited = self.workload_for(span_id)
            self._names.pop(span_id, None)
            claimed = span_id in self._claimed
        if claimed and span_id is not None:
            self._claimed.discard(span_id)
            if span.parent is not None:
                self.claim(span.parent.span_id)
        rt = runtime.current()
        if rt is None or claimed:
            return
        try:
            _capture_span(rt, span, inherited)
        except Exception:
            log.debug("modelsure: could not read a span", exc_info=True)

    def shutdown(self) -> None:
        self._names.clear()
        self._claimed.clear()

    def force_flush(self, timeout_millis: int = 30_000) -> bool:
        rt = runtime.current()
        return rt.flush(timeout_millis / 1000) if rt is not None else True


def claim_current_span() -> str | None:
    """Called by the client patches for each call they record: mark the current span as holding
    a recorded call, and return the workload the spans around it name."""
    from opentelemetry import trace

    context = trace.get_current_span().get_span_context()
    processor = _processor()
    if processor is None or not context.is_valid:
        return None
    processor.claim(context.span_id)
    return processor.workload_for(context.span_id)


def _processor() -> ModelSureSpanProcessor | None:
    from opentelemetry import trace

    found = getattr(trace.get_tracer_provider(), "_modelsure_processor", None)
    return found if isinstance(found, ModelSureSpanProcessor) else None


def _capture_span(rt: runtime.Runtime, span: ReadableSpan, inherited: str | None) -> None:
    attrs: Mapping[str, Any] = openinference_as_genai(dict(span.attributes or {}))
    model = attrs.get("gen_ai.response.model") or attrs.get("gen_ai.request.model")
    if not isinstance(model, str) or not model:
        return
    operation = attrs.get("gen_ai.operation.name")
    if operation is not None and operation not in _MODEL_OPERATIONS:
        return
    provider = attrs.get("gen_ai.provider.name") or attrs.get("gen_ai.system")
    provider = str(provider) if provider else None
    scope = span.instrumentation_scope.name if span.instrumentation_scope else ""
    if _already_captured(provider, scope):
        return
    if span.start_time is None or span.end_time is None:
        return

    call = Call(
        model=model,
        provider=provider,
        started_at=span.start_time / 1e9,
        total_ms=(span.end_time - span.start_time) / 1e6,
        first_token_ms=_first_token_ms(attrs),
        streaming=bool(attrs.get("gen_ai.request.stream") or attrs.get("llm.is_streaming")),
        input_tokens=_int(attrs, "gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens"),
        output_tokens=_int(attrs, "gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens"),
        cached_tokens=_int(
            attrs, "gen_ai.usage.cache_read.input_tokens", "gen_ai.usage.cache_read_input_tokens"
        ),
        tools=_tools(attrs),
        tool_calls=_output_tool_calls(attrs) or None,
    )
    workload = attrs.get("modelsure.workload")
    rt.capture(
        call,
        messages=lambda: _input_messages(span, attrs),
        content=lambda: _output_text(span, attrs),
        system=_system(attrs),
        sample_key=format(span.context.trace_id, "032x") if span.context else None,
        explicit_workload=workload if isinstance(workload, str) and workload else inherited,
    )


def _already_captured(provider: str | None, scope: str) -> bool:
    family = _PROVIDER_ALIASES.get((provider or "").lower())
    if family is None:
        family = next(
            (p for p in ("openai", "anthropic", "google", "bedrock") if p in scope.lower()), None
        )
    return family is not None and family in patched_providers


def _int(attrs: Mapping[str, Any], *names: str) -> int | None:
    for name in names:
        value = attrs.get(name)
        if isinstance(value, int) and not isinstance(value, bool):
            return value
    return None


def _first_token_ms(attrs: Mapping[str, Any]) -> float | None:
    seconds = attrs.get("gen_ai.client.operation.time_to_first_chunk") or attrs.get(
        "gen_ai.response.time_to_first_chunk"
    )
    return float(seconds) * 1000 if isinstance(seconds, (int, float)) else None


def _json(value: Any) -> Any:
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return None
    return None


def _flatten_parts(message: Any) -> Any:
    """`{role, parts: [{type: text, content}]}` → `{role, content}` when every part is text."""
    if not isinstance(message, dict) or "parts" not in message:
        return message
    parts = message.get("parts") or []
    if all(isinstance(p, dict) and p.get("type") == "text" for p in parts):
        return {
            "role": message.get("role"),
            "content": "".join(str(p.get("content", "")) for p in parts),
        }
    return {"role": message.get("role"), "content": parts}


def _indexed(attrs: Mapping[str, Any], prefix: str) -> list[dict[str, Any]]:
    """Collect `prefix.0.role`, `prefix.0.content`, `prefix.1.role`, … into a list of dicts."""
    items: dict[int, dict[str, Any]] = {}
    for key, value in attrs.items():
        if not key.startswith(prefix + "."):
            continue
        index, _, field = key[len(prefix) + 1 :].partition(".")
        if index.isdigit() and field:
            items.setdefault(int(index), {})[field] = value
    return [items[i] for i in sorted(items)]


def _system(attrs: Mapping[str, Any]) -> str:
    """The system prompt as text, for the workload fingerprint."""
    declared = attrs.get("gen_ai.system_instructions")
    if declared:
        parsed = _json(declared)
        return system_text(parsed if parsed is not None else declared)
    return system_text(_indexed_system(attrs))


def _indexed_system(attrs: Mapping[str, Any]) -> Any:
    if attrs.get("gen_ai.prompt.0.role") == "system":
        return attrs.get("gen_ai.prompt.0.content")
    return None


def _events(span: ReadableSpan, name: str, attribute: str) -> Any:
    for event in span.events or ():
        if event.name == name and event.attributes:
            return _json(event.attributes.get(attribute))
    return None


def _input_messages(span: ReadableSpan, attrs: Mapping[str, Any]) -> list[Any]:
    messages: list[Any] = []
    system = _json(attrs.get("gen_ai.system_instructions")) or attrs.get(
        "gen_ai.system_instructions"
    )
    if system:
        messages.append(
            _flatten_parts({"role": "system", "parts": system})
            if isinstance(system, list)
            else {"role": "system", "content": system}
        )
    parsed = _json(attrs.get("gen_ai.input.messages"))
    if isinstance(parsed, list):
        return messages + [_flatten_parts(m) for m in parsed]
    indexed = _indexed(attrs, "gen_ai.prompt")
    if indexed:
        return messages + [{"role": m.get("role"), "content": m.get("content")} for m in indexed]
    legacy = _events(span, "gen_ai.content.prompt", "gen_ai.prompt")
    return messages + (legacy if isinstance(legacy, list) else [])


def _output_text(span: ReadableSpan, attrs: Mapping[str, Any]) -> str:
    parsed = _json(attrs.get("gen_ai.output.messages"))
    if isinstance(parsed, list):
        return "".join(
            str(part.get("content", ""))
            for message in parsed
            if isinstance(message, dict)
            for part in message.get("parts") or []
            if isinstance(part, dict) and part.get("type") == "text"
        )
    indexed = _indexed(attrs, "gen_ai.completion")
    if indexed:
        return "".join(str(m.get("content") or "") for m in indexed[:1])
    legacy = _events(span, "gen_ai.content.completion", "gen_ai.completion")
    if isinstance(legacy, list) and legacy and isinstance(legacy[0], dict):
        return str(legacy[0].get("content") or "")
    return ""


def _output_tool_calls(attrs: Mapping[str, Any]) -> list[dict[str, Any]]:
    parsed = _json(attrs.get("gen_ai.output.messages"))
    if isinstance(parsed, list):
        return [
            {
                "id": str(part.get("id", "")),
                "name": str(part.get("name", "")),
                "arguments": part["arguments"]
                if isinstance(part.get("arguments"), str)
                else json.dumps(part.get("arguments", {}), separators=(",", ":")),
            }
            for message in parsed
            if isinstance(message, dict)
            for part in message.get("parts") or []
            if isinstance(part, dict) and part.get("type") == "tool_call"
        ]
    return [
        {
            "id": str(tc.get("id", "")),
            "name": str(tc.get("name", "")),
            "arguments": str(tc.get("arguments", "")),
        }
        for tc in _indexed(attrs, "gen_ai.completion.0.tool_calls")
    ]


def _tools(attrs: Mapping[str, Any]) -> list[Any] | None:
    parsed = _json(attrs.get("gen_ai.tool.definitions"))
    if isinstance(parsed, list):
        return parsed
    functions = _indexed(attrs, "llm.request.functions")
    return functions or None
