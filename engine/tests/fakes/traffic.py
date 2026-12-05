"""Synthetic production traffic for three workloads, in every ingest format.

Answers come from :func:`reference_answer`, the same function the fake endpoint uses, so the
recorded "current model" and a replay of ``fake-same`` agree exactly.
"""

from __future__ import annotations

import json
import secrets
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from .openai_server import reference_answer

TRIAGE_PROMPT = (
    "You triage support tickets for Halden. Reply in JSON with the fields category, priority "
    "and summary."
)
AGENT_PROMPT = "You help Halden customers with their orders. Use the tools to look things up."
CHAT_PROMPT = "You are a friendly support assistant for Halden Bank. Answer in two sentences."
LOOKUP_TOOL = {
    "type": "function",
    "function": {
        "name": "lookup_order",
        "description": "Find an order by its number.",
        "parameters": {
            "type": "object",
            "properties": {"order_id": {"type": "string"}, "region": {"type": "string"}},
            "required": ["order_id"],
        },
    },
}
_TOPICS = ("invoice", "card", "login", "refund", "delivery", "statement", "transfer", "address")
_ISSUES = ("was charged twice", "is missing", "does not work", "arrived late", "looks wrong")


@dataclass
class Call:
    """One recorded call, in OpenAI wire shape."""

    workload: str
    ts: datetime
    model: str
    messages: list[dict[str, Any]]
    tools: list[dict[str, Any]] | None
    content: str | None
    tool_calls: list[dict[str, Any]] | None
    input_tokens: int
    output_tokens: int
    first_token_ms: float
    total_ms: float


def _words(text: str) -> int:
    return len(text.split())


def make_calls(
    count: int, *, start: datetime | None = None, model: str = "fake-base"
) -> list[Call]:
    """``count`` calls spread evenly over the three workloads and over one UTC day."""
    start = start or datetime(2026, 12, 1, 9, 0, tzinfo=UTC)
    calls = []
    for i in range(count):
        kind = i % 3
        topic, issue = _TOPICS[i % len(_TOPICS)], _ISSUES[(i // 3) % len(_ISSUES)]
        if kind == 0:
            system, tools, name = TRIAGE_PROMPT, None, "triage"
            user = f"Ticket {i}: my {topic} {issue}, please help with case {1000 + i}"
        elif kind == 1:
            system, tools, name = AGENT_PROMPT, [LOOKUP_TOOL], "agent"
            user = f"Where is order HX{5000 + i}? The {topic} {issue}."
        else:
            system, tools, name = CHAT_PROMPT, None, "chat"
            user = f"Question {i} about my {topic}: it {issue}. What should I do?"
        messages = [{"role": "system", "content": system}, {"role": "user", "content": user}]
        reply = reference_answer({"messages": messages, "tools": tools})
        output = (reply.content or "") + "".join(c["arguments"] for c in reply.tool_calls or [])
        calls.append(
            Call(
                workload=name,
                ts=start + timedelta(seconds=40 * i),
                model=model,
                messages=messages,
                tools=tools,
                content=reply.content,
                tool_calls=reply.tool_calls,
                input_tokens=sum(_words(m["content"]) for m in messages),
                output_tokens=max(1, _words(output)),
                first_token_ms=120.0 + (i % 17) * 5,
                total_ms=400.0 + (i % 23) * 20,
            )
        )
    return calls


def _wire_tool_calls(call: Call) -> list[dict[str, Any]] | None:
    if not call.tool_calls:
        return None
    return [
        {
            "id": c["id"],
            "type": "function",
            "function": {"name": c["name"], "arguments": c["arguments"]},
        }
        for c in call.tool_calls
    ]


def native_batch(calls: list[Call]) -> dict[str, Any]:
    """``POST /ingest/v1/requests`` body."""
    return {
        "requests": [
            {
                "id": f"native-{index}",
                "ts": c.ts.isoformat(),
                "model": c.model,
                "provider": "acme",
                "messages": c.messages,
                "tools": c.tools,
                "response": {"content": c.content, "tool_calls": _wire_tool_calls(c)},
                "usage": {"input_tokens": c.input_tokens, "output_tokens": c.output_tokens},
                "latency": {"first_token_ms": c.first_token_ms, "total_ms": c.total_ms},
                "streaming": True,
            }
            for index, c in enumerate(calls)
        ]
    }


def _attr(key: str, value: Any) -> dict[str, Any]:
    if isinstance(value, bool):
        wrapped = {"boolValue": value}
    elif isinstance(value, int):
        wrapped = {"intValue": str(value)}
    elif isinstance(value, float):
        wrapped = {"doubleValue": value}
    else:
        wrapped = {"stringValue": value if isinstance(value, str) else json.dumps(value)}
    return {"key": key, "value": wrapped}


def _span(c: Call, style: int) -> dict[str, Any]:
    """One GenAI span. ``style`` 0: indexed attributes, 1: JSON messages, 2: events."""
    start_ns = int(c.ts.timestamp() * 1e9)
    attrs = [
        _attr("gen_ai.system", "acme"),
        _attr("gen_ai.request.model", c.model),
        _attr("gen_ai.usage.input_tokens", c.input_tokens),
        _attr("gen_ai.usage.output_tokens", c.output_tokens),
        _attr("gen_ai.request.stream", True),
        _attr("gen_ai.response.time_to_first_chunk", c.first_token_ms / 1000),
    ]
    events: list[dict[str, Any]] = []
    if c.tools:
        attrs.append(_attr("gen_ai.tool.definitions", c.tools))
    if style == 0:
        for i, m in enumerate(c.messages):
            attrs += [
                _attr(f"gen_ai.prompt.{i}.role", m["role"]),
                _attr(f"gen_ai.prompt.{i}.content", m["content"]),
            ]
        attrs.append(_attr("gen_ai.completion.0.role", "assistant"))
        if c.content is not None:
            attrs.append(_attr("gen_ai.completion.0.content", c.content))
        for j, t in enumerate(c.tool_calls or []):
            attrs += [
                _attr(f"gen_ai.completion.0.tool_calls.{j}.id", t["id"]),
                _attr(f"gen_ai.completion.0.tool_calls.{j}.name", t["name"]),
                _attr(f"gen_ai.completion.0.tool_calls.{j}.arguments", t["arguments"]),
            ]
    elif style == 1:
        system = [m for m in c.messages if m["role"] == "system"]
        rest = [m for m in c.messages if m["role"] != "system"]
        attrs.append(
            _attr(
                "gen_ai.system_instructions",
                [{"type": "text", "content": m["content"]} for m in system],
            )
        )
        attrs.append(
            _attr(
                "gen_ai.input.messages",
                [
                    {"role": m["role"], "parts": [{"type": "text", "content": m["content"]}]}
                    for m in rest
                ],
            )
        )
        parts: list[dict[str, Any]] = []
        if c.content is not None:
            parts.append({"type": "text", "content": c.content})
        parts += [
            {
                "type": "tool_call",
                "id": t["id"],
                "name": t["name"],
                "arguments": json.loads(t["arguments"]),
            }
            for t in c.tool_calls or []
        ]
        attrs.append(_attr("gen_ai.output.messages", [{"role": "assistant", "parts": parts}]))
    else:
        for m in c.messages:
            events.append(
                {
                    "name": f"gen_ai.{m['role']}.message",
                    "attributes": [_attr("content", m["content"])],
                }
            )
        events.append(
            {
                "name": "gen_ai.choice",
                "attributes": [
                    _attr("message", {"content": c.content, "tool_calls": _wire_tool_calls(c)}),
                ],
            }
        )
    return {
        "traceId": secrets.token_hex(16),
        "spanId": secrets.token_hex(8),
        "name": f"chat {c.model}",
        "startTimeUnixNano": str(start_ns),
        "endTimeUnixNano": str(start_ns + int(c.total_ms * 1e6)),
        "attributes": attrs,
        "events": events,
    }


def otlp_batch(calls: list[Call]) -> dict[str, Any]:
    """``POST /ingest/v1/traces`` body, cycling through the three GenAI message styles."""
    unrelated = {
        "traceId": secrets.token_hex(16),
        "spanId": secrets.token_hex(8),
        "name": "GET /health",
        "attributes": [],
    }
    return {
        "resourceSpans": [
            {
                "resource": {"attributes": [_attr("service.name", "halden-support")]},
                "scopeSpans": [
                    {"spans": [unrelated, *(_span(c, i % 3) for i, c in enumerate(calls))]}
                ],
            }
        ]
    }


def litellm_batch(calls: list[Call], model_group: str | None = None) -> list[dict[str, Any]]:
    """``POST /ingest/v1/litellm`` body: StandardLoggingPayload objects.

    ``model_group`` is the ``model_name`` the caller asked the proxy for, when it differs.
    """
    payloads = []
    for c in calls:
        start = c.ts.timestamp()
        message: dict[str, Any] = {"role": "assistant", "content": c.content}
        if c.tool_calls:
            message["tool_calls"] = _wire_tool_calls(c)
        payloads.append(
            {
                "id": f"litellm-{secrets.token_hex(6)}",
                "call_type": "acompletion",
                "status": "success",
                "model": c.model,
                **({"model_group": model_group} if model_group else {}),
                "custom_llm_provider": "acme",
                "startTime": start,
                "completionStartTime": start + c.first_token_ms / 1000,
                "endTime": start + c.total_ms / 1000,
                "prompt_tokens": c.input_tokens,
                "completion_tokens": c.output_tokens,
                "messages": c.messages,
                "model_parameters": {"stream": True, **({"tools": c.tools} if c.tools else {})},
                "response": {"choices": [{"index": 0, "message": message}], "usage": {}},
                "metadata": {"user_api_key_alias": "support-service"},
                "request_tags": [],
            }
        )
    return payloads


def as_litellm_log(body: dict[str, Any], headers: dict[str, str]) -> dict[str, Any]:
    """What a LiteLLM proxy's logging callback reports for a call it forwarded: the body's
    ``metadata.tags`` become ``request_tags``, ``user`` the end user, ``x-`` headers
    ``requester_custom_headers`` and the body's ``metadata`` ``requester_metadata``.
    """
    metadata = body.get("metadata") or {}
    start = datetime.now(UTC).timestamp()
    return {
        "id": f"litellm-{secrets.token_hex(6)}",
        "call_type": "acompletion",
        "status": "success",
        "model": body["model"],
        "model_group": body["model"],
        "custom_llm_provider": "openai",
        "startTime": start,
        "endTime": start + 0.4,
        "prompt_tokens": 10,
        "completion_tokens": 5,
        "messages": body["messages"],
        "model_parameters": {k: v for k, v in body.items() if k in ("temperature", "stream")},
        "response": {"choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}}]},
        "end_user": body.get("user") or "",
        "metadata": {
            "user_api_key_alias": "modelsure",
            "requester_metadata": metadata,
            "requester_custom_headers": {k: v for k, v in headers.items() if k.startswith("x-")},
        },
        "request_tags": list(metadata.get("tags") or []),
    }
