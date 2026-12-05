"""OTLP/HTTP JSON traces carrying OpenTelemetry GenAI spans.

GenAI instrumentation has used three ways to carry the conversation, and real traffic mixes them:

* indexed attributes, ``gen_ai.prompt.0.role`` / ``gen_ai.completion.0.content`` (OpenLLMetry
  and older semantic conventions);
* JSON attributes, ``gen_ai.input.messages`` / ``gen_ai.output.messages`` /
  ``gen_ai.system_instructions`` (current conventions);
* span events, ``gen_ai.user.message`` / ``gen_ai.choice`` and friends (the event-based
  conventions in between).

All three are read. Spans that are not LLM calls (no ``gen_ai.*`` model attribute) are skipped,
so a customer can point a whole collector at us without filtering first.
"""

from __future__ import annotations

import base64
import json
import re
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any

from modelsure import own_calls
from modelsure.ingest import modality
from modelsure.ingest.record import (
    Message,
    Parsed,
    RecordError,
    RequestRecord,
    ToolCall,
    arguments_json,
    as_float,
    as_int,
    normalise_tool_calls,
    normalise_tools,
    text_of,
    to_datetime,
)

_INDEXED = re.compile(r"^gen_ai\.(prompt|completion)\.(\d+)\.(.+)$")
_TOOL_DEF = re.compile(r"^llm\.request\.functions\.(\d+)\.(name|description|parameters)$")
_EVENT_ROLES = {
    "gen_ai.system.message": "system",
    "gen_ai.user.message": "user",
    "gen_ai.assistant.message": "assistant",
    "gen_ai.tool.message": "tool",
}


def _value(raw: Any) -> Any:
    """Decode an OTLP ``AnyValue``."""
    if not isinstance(raw, dict):
        return raw
    if "stringValue" in raw:
        return raw["stringValue"]
    if "intValue" in raw:
        return int(raw["intValue"])
    if "doubleValue" in raw:
        return float(raw["doubleValue"])
    if "boolValue" in raw:
        return bool(raw["boolValue"])
    if "arrayValue" in raw:
        return [_value(v) for v in raw["arrayValue"].get("values", [])]
    if "kvlistValue" in raw:
        return _attributes(raw["kvlistValue"].get("values", []))
    return None


def _attributes(items: Any) -> dict[str, Any]:
    if not isinstance(items, list):
        return {}
    return {item["key"]: _value(item.get("value")) for item in items if isinstance(item, dict)}


def _json(value: Any) -> Any:
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return value
    return value


def _first(attrs: dict[str, Any], *keys: str) -> Any:
    for key in keys:
        if attrs.get(key) not in (None, ""):
            return attrs[key]
    return None


def _from_parts(role: str, parts: list[Any]) -> Message:
    """A current-convention message (``{"role", "parts": [...]}``) in chat shape."""
    texts: list[str] = []
    calls: list[ToolCall] = []
    message: Message = {"role": role}
    for part in parts:
        if not isinstance(part, dict):
            texts.append(str(part))
            continue
        kind = part.get("type")
        if kind == "tool_call":
            calls.append(
                {
                    "id": part.get("id"),
                    "name": str(part.get("name")),
                    "arguments": arguments_json(part.get("arguments")),
                }
            )
        elif kind == "tool_call_response":
            message["tool_call_id"] = part.get("id")
            response = part.get("response")
            texts.append(response if isinstance(response, str) else json.dumps(response))
        else:
            texts.append(text_of(part.get("content") if "content" in part else part))
    message["content"] = "".join(texts)
    if calls:
        message["tool_calls"] = calls
    return message


def _structured_messages(value: Any) -> list[Message]:
    decoded = _json(value)
    if not isinstance(decoded, list):
        return []
    messages: list[Message] = []
    for item in decoded:
        if not isinstance(item, dict):
            continue
        role = str(item.get("role") or "user")
        if isinstance(item.get("parts"), list):
            messages.append(_from_parts(role, item["parts"]))
        else:
            message: Message = {"role": role, "content": text_of(item.get("content"))}
            calls = normalise_tool_calls(item.get("tool_calls"))
            if calls:
                message["tool_calls"] = calls
            messages.append(message)
    return messages


def _indexed(attrs: dict[str, Any]) -> tuple[list[Message], list[Message]]:
    """Read ``gen_ai.prompt.N.*`` and ``gen_ai.completion.N.*`` attributes."""
    grouped: dict[str, dict[int, dict[str, Any]]] = {"prompt": {}, "completion": {}}
    for key, value in attrs.items():
        match = _INDEXED.match(key)
        if match:
            side, index, field_name = match.group(1), int(match.group(2)), match.group(3)
            grouped[side].setdefault(index, {})[field_name] = value

    def build(side: str, default_role: str) -> list[Message]:
        messages: list[Message] = []
        for _, fields in sorted(grouped[side].items()):
            message: Message = {
                "role": str(fields.get("role") or default_role),
                "content": text_of(fields.get("content")),
            }
            calls: dict[int, dict[str, Any]] = {}
            for name, value in fields.items():
                call = re.match(r"^tool_calls\.(\d+)\.(id|name|arguments)$", name)
                if call:
                    calls.setdefault(int(call.group(1)), {})[call.group(2)] = value
            if calls:
                message["tool_calls"] = [
                    {
                        "id": c.get("id"),
                        "name": str(c.get("name")),
                        "arguments": arguments_json(c.get("arguments")),
                    }
                    for _, c in sorted(calls.items())
                ]
            if fields.get("tool_call_id"):
                message["tool_call_id"] = str(fields["tool_call_id"])
            messages.append(message)
        return messages

    return build("prompt", "user"), build("completion", "assistant")


def _from_events(events: Any) -> tuple[list[Message], list[Message]]:
    prompt: list[Message] = []
    completion: list[Message] = []
    for event in events if isinstance(events, list) else []:
        name = event.get("name")
        attrs = _attributes(event.get("attributes"))
        if name in _EVENT_ROLES:
            body = _json(attrs.get("content") or attrs.get("gen_ai.event.content") or "")
            message: Message = {"role": _EVENT_ROLES[name], "content": text_of(body)}
            calls = normalise_tool_calls(_json(attrs.get("tool_calls")))
            if calls:
                message["tool_calls"] = calls
            if attrs.get("id") and name == "gen_ai.tool.message":
                message["tool_call_id"] = str(attrs["id"])
            prompt.append(message)
        elif name == "gen_ai.choice":
            body = _json(attrs.get("message") or attrs.get("gen_ai.event.content") or {})
            if isinstance(body, dict):
                message = {"role": "assistant", "content": text_of(body.get("content"))}
                calls = normalise_tool_calls(body.get("tool_calls"))
                if calls:
                    message["tool_calls"] = calls
            else:
                message = {"role": "assistant", "content": text_of(body)}
            completion.append(message)
    return prompt, completion


def _tools(attrs: dict[str, Any]) -> list[dict[str, Any]] | None:
    declared = _json(attrs.get("gen_ai.tool.definitions"))
    if isinstance(declared, list):
        return normalise_tools(declared)
    indexed: dict[int, dict[str, Any]] = {}
    for key, value in attrs.items():
        match = _TOOL_DEF.match(key)
        if match:
            field_value = _json(value) if match.group(2) == "parameters" else value
            indexed.setdefault(int(match.group(1)), {})[match.group(2)] = field_value
    return normalise_tools([tool for _, tool in sorted(indexed.items())])


# GenAI operations that are not a model answering: tool runs, agent setup, embeddings.
_NOT_MODEL_CALLS = {"execute_tool", "create_agent", "embeddings", "embedding", "rerank"}


def _is_llm_span(attrs: dict[str, Any]) -> bool:
    operation = str(attrs.get("gen_ai.operation.name") or "")
    if operation in _NOT_MODEL_CALLS:
        return False
    if operation == "invoke_agent" and not _model_of(attrs):
        return False
    return any(
        key in attrs
        for key in (
            "gen_ai.request.model",
            "gen_ai.response.model",
            "gen_ai.system",
            "gen_ai.provider.name",
        )
    )


def _openinference_messages(attrs: dict[str, Any], prefix: str) -> list[Message]:
    """``llm.input_messages.0.message.role`` and friends, as chat messages."""
    fields: dict[int, dict[str, Any]] = {}
    pattern = re.compile(rf"^{re.escape(prefix)}\.(\d+)\.message\.(.+)$")
    for key, value in attrs.items():
        match = pattern.match(key)
        if match:
            fields.setdefault(int(match.group(1)), {})[match.group(2)] = value
    messages: list[Message] = []
    for _, item in sorted(fields.items()):
        texts = [
            str(v)
            for k, v in sorted(item.items())
            if k.startswith("contents.") and k.endswith(".message_content.text")
        ]
        message: Message = {
            "role": str(item.get("role") or "user"),
            "content": text_of(item.get("content")) if "content" in item else "".join(texts),
        }
        calls: dict[int, dict[str, Any]] = {}
        for key, value in item.items():
            call = re.match(
                r"^tool_calls\.(\d+)\.tool_call\.(?:function\.)?(name|arguments|id)$", key
            )
            if call:
                calls.setdefault(int(call.group(1)), {})[call.group(2)] = value
        if calls:
            message["tool_calls"] = [
                {
                    "id": c.get("id"),
                    "name": str(c.get("name")),
                    "arguments": arguments_json(c.get("arguments")),
                }
                for _, c in sorted(calls.items())
            ]
        if item.get("tool_call_id"):
            message["tool_call_id"] = str(item["tool_call_id"])
        messages.append(message)
    return messages


def openinference_as_genai(attrs: dict[str, Any]) -> dict[str, Any]:
    """Translate an OpenInference LLM span (Arize Phoenix, LangChain and LlamaIndex
    instrumentors) into the GenAI attribute names the rest of this module reads."""
    if str(attrs.get("openinference.span.kind") or "").upper() != "LLM" or not attrs.get(
        "llm.model_name"
    ):
        return attrs
    view = dict(attrs)
    view["gen_ai.request.model"] = attrs["llm.model_name"]
    provider = attrs.get("llm.provider") or attrs.get("llm.system")
    if provider:
        view["gen_ai.provider.name"] = provider
    prompt = _openinference_messages(attrs, "llm.input_messages")
    answer = _openinference_messages(attrs, "llm.output_messages")
    if prompt or answer:
        view["gen_ai.input.messages"] = json.dumps(prompt)
        view["gen_ai.output.messages"] = json.dumps(answer)
    for source, target in (
        ("llm.token_count.prompt", "gen_ai.usage.input_tokens"),
        ("llm.token_count.completion", "gen_ai.usage.output_tokens"),
        ("llm.token_count.prompt_details.cache_read", "gen_ai.usage.cache_read.input_tokens"),
    ):
        if attrs.get(source) is not None:
            view[target] = attrs[source]
    parameters = _json(attrs.get("llm.invocation_parameters"))
    if isinstance(parameters, dict):
        for name in ("temperature", "max_tokens", "top_p"):
            if parameters.get(name) is not None:
                view[f"gen_ai.request.{name}"] = parameters[name]
        if parameters.get("stream"):
            view["gen_ai.request.stream"] = True
    tools = [
        _json(value)
        for key, value in sorted(attrs.items())
        if re.match(r"^llm\.tools\.\d+\.tool\.json_schema$", key)
    ]
    if tools:
        view["gen_ai.tool.definitions"] = json.dumps([t for t in tools if isinstance(t, dict)])
    return view


def parse_span(
    span: dict[str, Any], resource: dict[str, Any], context: dict[str, str] | None = None
) -> RequestRecord | None:
    """One span as a record, or ``None`` when it is not an LLM call.

    ``context`` carries names found on the span's ancestors (``workflow``, ``node``), which
    LangChain and LangGraph set on the spans around a model call rather than on the call itself.
    """
    attrs = openinference_as_genai(_attributes(span.get("attributes")))
    if not _is_llm_span(attrs):
        return None
    model = _first(attrs, "gen_ai.response.model", "gen_ai.request.model")
    if not model:
        raise RecordError("span has no gen_ai.request.model")

    system = _structured_messages(attrs.get("gen_ai.system_instructions"))
    prompt = _structured_messages(attrs.get("gen_ai.input.messages"))
    completion = _structured_messages(attrs.get("gen_ai.output.messages"))
    if not prompt and not completion:
        prompt, completion = _indexed(attrs)
    if not prompt and not completion:
        prompt, completion = _from_events(span.get("events"))
    if system and not any(m["role"] == "system" for m in prompt):
        joined = "\n\n".join(m.get("content", "") for m in system)
        prompt = [{"role": "system", "content": joined}, *prompt]

    answer = completion[0] if completion else None
    start = span.get("startTimeUnixNano")
    end = span.get("endTimeUnixNano")
    total_ms = (int(end) - int(start)) / 1e6 if start and end else None
    first_token_s = as_float(
        _first(attrs, "gen_ai.response.time_to_first_chunk", "gen_ai.server.time_to_first_token")
    )
    tags = {
        k.removeprefix("modelsure.tag."): str(v)
        for k, v in attrs.items()
        if k.startswith("modelsure.tag.")
    }
    names = {**(context or {}), **span_names(attrs)}
    workflow, node = names.get("workflow"), names.get("node")
    if workflow:
        tags.setdefault("agent", workflow)
    if node:
        tags.setdefault("node", node)
    agent = _first(attrs, "gen_ai.agent.id", "gen_ai.agent.name")
    if agent and not workflow:
        tags.setdefault("agent_id", str(agent))
    service = resource.get("service.name")
    if service:
        tags.setdefault("service", str(service))
    status_code = (span.get("status") or {}).get("code")
    metadata_only = bool(attrs.get("modelsure.metadata_only")) or not (prompt and answer)

    params: dict[str, Any] = {}
    for key, name in (
        ("gen_ai.request.temperature", "temperature"),
        ("gen_ai.request.max_tokens", "max_tokens"),
        ("gen_ai.request.top_p", "top_p"),
    ):
        if attrs.get(key) is not None:
            params[name] = attrs[key]

    record = RequestRecord(
        ts=to_datetime(start),
        model=str(model),
        provider=_first(attrs, "gen_ai.provider.name", "gen_ai.system"),
        messages=None if metadata_only else prompt,
        tools=_tools(attrs),
        params=params,
        response_content=None if metadata_only or answer is None else answer.get("content", ""),
        response_tool_calls=None if metadata_only or answer is None else answer.get("tool_calls"),
        input_tokens=as_int(
            _first(attrs, "gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens")
        ),
        output_tokens=as_int(
            _first(attrs, "gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens")
        ),
        cached_tokens=as_int(
            _first(
                attrs,
                "gen_ai.usage.cache_read.input_tokens",
                "gen_ai.usage.cache_read_input_tokens",
            )
        ),
        reasoning_tokens=as_int(attrs.get("gen_ai.usage.reasoning_tokens")),
        first_token_ms=first_token_s * 1000 if first_token_s is not None else None,
        total_ms=total_ms,
        streaming=bool(_first(attrs, "gen_ai.request.stream", "llm.is_streaming")),
        status="error" if status_code in (2, "STATUS_CODE_ERROR") else "ok",
        external_id=span.get("spanId") or None,
        trace_id=span.get("traceId") or None,
        workload=_first(attrs, "modelsure.workload") or join_names(workflow, node),
        tags=tags,
        metadata_only=metadata_only,
        own_call=own_calls.is_own(attrs),
    )
    modality.classify(record)
    return record


# ---- names from the spans around a call ---------------------------------------------------

_WORKFLOW_KEYS = ("traceloop.workflow.name",)
_NODE_KEYS = (
    "langgraph.node",
    "traceloop.association.properties.langgraph_node",
    "metadata.langgraph_node",
)


def span_names(attrs: dict[str, Any]) -> dict[str, str]:
    """The workflow (LangChain ``run_name``, OpenLLMetry ``traceloop.workflow.name``) and the
    LangGraph node a span declares about itself, if any."""
    names: dict[str, str] = {}
    workflow = _first(attrs, *_WORKFLOW_KEYS)
    if workflow:
        names["workflow"] = str(workflow)
    node = _first(attrs, *_NODE_KEYS)
    if not node:
        metadata = _json(attrs.get("metadata"))
        if isinstance(metadata, dict) and metadata.get("langgraph_node"):
            node = metadata["langgraph_node"]
    if node:
        names["node"] = str(node)
    return names


def join_names(workflow: str | None, node: str | None) -> str | None:
    """``credit-agent/planner``: the workflow and node a call ran in, as one workload name."""
    if workflow and node and node != workflow:
        return f"{workflow}/{node}"
    return workflow or node


# ---- whole requests ------------------------------------------------------------------------


@dataclass
class _Entry:
    span: dict[str, Any]
    resource: dict[str, Any]
    attrs: dict[str, Any]
    llm: bool


class RecentCalls:
    """Remembers, across batches, which spans had a model-call child, and with which model.

    A span exporter sends a child as soon as it ends, so the LangChain span wrapping an OpenAI
    call often arrives a batch after the call itself. Remembering the child's parent lets the
    wrapper be recognised as the same call then. Bounded, oldest forgotten first.
    """

    def __init__(self, limit: int = 100_000) -> None:
        self.limit = limit
        self._parents: OrderedDict[str, str] = OrderedDict()

    def add(self, parent_span_id: str, model: str) -> None:
        self._parents[parent_span_id] = model
        self._parents.move_to_end(parent_span_id)
        while len(self._parents) > self.limit:
            self._parents.popitem(last=False)

    def child_model(self, span_id: str) -> str | None:
        return self._parents.get(span_id)


def _same_model(a: str | None, b: str | None) -> bool:
    """``gpt-4.1`` and ``openai/gpt-4.1-2025-04-14`` name the same model for this purpose."""
    if not a or not b:
        return False
    x, y = (m.lower().rsplit("/", 1)[-1] for m in (a, b))
    return x == y or x.startswith(y) or y.startswith(x)


def _model_of(attrs: dict[str, Any]) -> str | None:
    model = _first(attrs, "gen_ai.response.model", "gen_ai.request.model")
    return str(model) if model else None


def parse_otlp_batch(payload: Any, recent: RecentCalls | None = None) -> Parsed:
    """Parse an ``ExportTraceServiceRequest`` (already JSON-shaped) into records.

    Spans that are not model calls are skipped and counted. When a model-call span wraps
    another for the same model (a LangChain span around the OpenAI client's span), only the
    inner one is kept, carrying the outer one's names.
    """
    if not isinstance(payload, dict) or not isinstance(payload.get("resourceSpans"), list):
        raise RecordError("expected an OTLP JSON body with 'resourceSpans'")
    parsed = Parsed()
    entries: dict[str, _Entry] = {}
    order: list[_Entry] = []
    for resource_spans in payload["resourceSpans"]:
        if not isinstance(resource_spans, dict):
            continue
        resource = _attributes((resource_spans.get("resource") or {}).get("attributes"))
        for scope_spans in resource_spans.get("scopeSpans") or []:
            for span in scope_spans.get("spans") or [] if isinstance(scope_spans, dict) else []:
                if not isinstance(span, dict):
                    continue
                attrs = openinference_as_genai(_attributes(span.get("attributes")))
                entry = _Entry(span, resource, attrs, _is_llm_span(attrs))
                order.append(entry)
                if span.get("spanId"):
                    entries[str(span["spanId"])] = entry

    def ancestors(entry: _Entry) -> list[_Entry]:
        chain: list[_Entry] = []
        parent_id = entry.span.get("parentSpanId")
        while parent_id and parent_id in entries and len(chain) < 64:
            parent = entries[parent_id]
            chain.append(parent)
            parent_id = parent.span.get("parentSpanId")
        return chain

    wrappers: set[int] = set()
    for entry in order:
        if not entry.llm:
            continue
        model = _model_of(entry.attrs)
        parent_id = entry.span.get("parentSpanId")
        if recent is not None and parent_id and model:
            recent.add(str(parent_id), model)
        for ancestor in ancestors(entry):
            if ancestor.llm:
                if _same_model(model, _model_of(ancestor.attrs)):
                    wrappers.add(id(ancestor))
                break

    for entry in order:
        if not entry.llm:
            parsed.skip("not a model call")
            continue
        span_id = str(entry.span.get("spanId") or "")
        child_model = recent.child_model(span_id) if recent is not None and span_id else None
        if id(entry) in wrappers or _same_model(child_model, _model_of(entry.attrs)):
            parsed.skip("wraps a model call already counted")
            continue
        context: dict[str, str] = {}
        for ancestor in reversed(ancestors(entry)):
            context.update(span_names(ancestor.attrs))
        try:
            record = parse_span(entry.span, entry.resource, context)
        except RecordError as error:
            parsed.problems.append(f"span {span_id or '?'}: {error}")
            continue
        if record is not None:
            parsed.records.append(record)
    return parsed


def parse_otlp(payload: Any) -> tuple[list[RequestRecord], list[str]]:
    """Parse an ``ExportTraceServiceRequest`` in JSON. Non-LLM spans are ignored silently."""
    parsed = parse_otlp_batch(payload)
    return parsed.records, parsed.problems


def decode_protobuf(data: bytes) -> dict[str, Any]:
    """An OTLP/HTTP protobuf body as the same dictionary the JSON encoding gives.

    Raises :class:`RecordError` if the bytes are not an ``ExportTraceServiceRequest``.
    """
    from google.protobuf.json_format import MessageToDict  # type: ignore[import-untyped]
    from google.protobuf.message import DecodeError  # type: ignore[import-untyped]
    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
        ExportTraceServiceRequest,
    )

    message = ExportTraceServiceRequest()
    try:
        message.ParseFromString(data)
    except DecodeError as error:
        raise RecordError("body is not an OTLP protobuf ExportTraceServiceRequest") from error
    decoded: dict[str, Any] = MessageToDict(message)
    for resource_spans in decoded.get("resourceSpans", []):
        for scope_spans in resource_spans.get("scopeSpans", []):
            for span in scope_spans.get("spans", []):
                for key in ("traceId", "spanId", "parentSpanId"):
                    if span.get(key):
                        span[key] = base64.b64decode(span[key]).hex()
    return decoded
