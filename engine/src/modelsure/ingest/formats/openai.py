"""OpenAI chat-completions request and response pairs, one per line.

Each line is ``{"request": {...}, "response": {...}}`` where ``request`` is the body sent to
``/v1/chat/completions`` and ``response`` the ``chat.completion`` object that came back. The
Batch API output shape (``"response": {"body": {...}}``) is accepted too. Optional top-level
``ts``, ``latency_ms``, ``workload`` and ``metadata`` fill in what the bodies cannot.
"""

from __future__ import annotations

from typing import Any

from modelsure.ingest.record import (
    RecordError,
    RequestRecord,
    as_float,
    as_int,
    as_object,
    normalise_messages,
    normalise_tool_calls,
    normalise_tools,
    text_of,
    to_datetime,
)


def parse_openai_pair(item: Any) -> RequestRecord:
    if not isinstance(item, dict) or not isinstance(item.get("request"), dict):
        raise RecordError('expected {"request": {...}, "response": {...}}')
    request = item["request"]
    request = request.get("body", request) if "messages" not in request else request
    response = item.get("response") or {}
    if isinstance(response, dict) and isinstance(response.get("body"), dict):
        response = response["body"]
    model = response.get("model") or request.get("model")
    if not model:
        raise RecordError("no model in the request or response")
    choices = response.get("choices") or [{}]
    message = choices[0].get("message") or {}
    usage = response.get("usage") or {}
    metadata = as_object(item.get("metadata"))
    tags = {str(k): str(v) for k, v in metadata.items()}
    content = message.get("content")
    created = response.get("created")
    return RequestRecord(
        ts=to_datetime(item.get("ts") or created),
        model=str(model),
        provider=item.get("provider") or "openai",
        messages=normalise_messages(request.get("messages")),
        tools=normalise_tools(request.get("tools")),
        params={
            k: request[k]
            for k in (
                "temperature",
                "max_tokens",
                "max_completion_tokens",
                "top_p",
                "response_format",
            )
            if k in request
        },
        response_content=None if content is None else text_of(content),
        response_tool_calls=normalise_tool_calls(message.get("tool_calls")),
        input_tokens=as_int(usage.get("prompt_tokens")),
        output_tokens=as_int(usage.get("completion_tokens")),
        cached_tokens=as_int((usage.get("prompt_tokens_details") or {}).get("cached_tokens")),
        reasoning_tokens=as_int(
            (usage.get("completion_tokens_details") or {}).get("reasoning_tokens")
        ),
        total_ms=as_float(item.get("latency_ms")),
        first_token_ms=as_float(item.get("first_token_ms")),
        streaming=bool(request.get("stream")),
        external_id=str(item.get("id") or response.get("id") or "") or None,
        workload=item.get("workload") or metadata.get("workload"),
        tags=tags,
    )
