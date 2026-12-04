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

import json
import re
from typing import Any

from modelsure.ingest.record import (
    Message,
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


def _is_llm_span(attrs: dict[str, Any]) -> bool:
    return any(
        key in attrs
        for key in (
            "gen_ai.request.model",
            "gen_ai.response.model",
            "gen_ai.system",
            "gen_ai.provider.name",
        )
    )


def parse_span(span: dict[str, Any], resource: dict[str, Any]) -> RequestRecord | None:
    """One span as a record, or ``None`` when it is not an LLM call."""
    attrs = _attributes(span.get("attributes"))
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
    agent = _first(attrs, "gen_ai.agent.id", "gen_ai.agent.name")
    if agent:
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

    return RequestRecord(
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
        workload=_first(attrs, "modelsure.workload"),
        tags=tags,
        metadata_only=metadata_only,
    )


def parse_otlp(payload: Any) -> tuple[list[RequestRecord], list[str]]:
    """Parse an ``ExportTraceServiceRequest`` in JSON. Non-LLM spans are ignored silently."""
    if not isinstance(payload, dict) or not isinstance(payload.get("resourceSpans"), list):
        raise RecordError("expected an OTLP JSON body with 'resourceSpans'")
    records: list[RequestRecord] = []
    problems: list[str] = []
    for resource_spans in payload["resourceSpans"]:
        resource = _attributes((resource_spans.get("resource") or {}).get("attributes"))
        for scope_spans in resource_spans.get("scopeSpans") or []:
            for span in scope_spans.get("spans") or []:
                try:
                    record = parse_span(span, resource)
                except RecordError as error:
                    problems.append(f"span {span.get('spanId', '?')}: {error}")
                    continue
                if record is not None:
                    records.append(record)
    return records, problems
