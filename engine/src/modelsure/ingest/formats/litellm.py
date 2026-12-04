"""LiteLLM ``StandardLoggingPayload`` objects.

These arrive from the proxy's ``generic_api`` callback (a JSON list per batch) or from log files
the proxy wrote. Only chat completions are kept; embeddings and image calls are skipped.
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

_CHAT_CALLS = {
    "completion",
    "acompletion",
    "chat_completion",
    "text_completion",
    "atext_completion",
}


def _response_message(response: Any) -> tuple[str | None, list[dict[str, Any]] | None]:
    if isinstance(response, str):
        return response, None
    if not isinstance(response, dict):
        return None, None
    choices = response.get("choices") or []
    if not choices:
        return None, None
    message = choices[0].get("message") or {}
    if not message and "text" in choices[0]:
        return str(choices[0]["text"]), None
    content = message.get("content")
    return (
        None if content is None else text_of(content),
        normalise_tool_calls(message.get("tool_calls")),
    )


def _usage(payload: dict[str, Any]) -> tuple[int, int, int, int]:
    response = as_object(payload.get("response"))
    usage = response.get("usage") or {}
    prompt_details = usage.get("prompt_tokens_details") or {}
    completion_details = usage.get("completion_tokens_details") or {}
    return (
        as_int(payload.get("prompt_tokens") or usage.get("prompt_tokens")),
        as_int(payload.get("completion_tokens") or usage.get("completion_tokens")),
        as_int(prompt_details.get("cached_tokens")),
        as_int(completion_details.get("reasoning_tokens")),
    )


def _workload(metadata: dict[str, Any], request_tags: list[Any]) -> str | None:
    requester = metadata.get("requester_metadata") or {}
    for source in (metadata, requester):
        if isinstance(source, dict) and source.get("workload"):
            return str(source["workload"])
    for tag in request_tags:
        if isinstance(tag, str) and tag.startswith("workload:"):
            return tag.removeprefix("workload:")
    return None


def parse_litellm_item(item: Any) -> RequestRecord | None:
    """One payload as a record, ``None`` for calls that are not chat completions."""
    if not isinstance(item, dict):
        raise RecordError("each payload must be an object")
    call_type = item.get("call_type")
    if call_type and call_type not in _CHAT_CALLS:
        return None
    model = item.get("model") or item.get("model_group")
    if not model:
        raise RecordError("'model' is required")
    metadata = as_object(item.get("metadata"))
    request_tags = item.get("request_tags") or []
    model_parameters = item.get("model_parameters") or {}
    content, tool_calls = _response_message(item.get("response"))
    input_tokens, output_tokens, cached, reasoning = _usage(item)
    start = as_float(item.get("startTime"))
    end = as_float(item.get("endTime"))
    first = as_float(item.get("completionStartTime"))
    streaming = bool(item.get("stream") or model_parameters.get("stream"))

    tags: dict[str, str] = {}
    alias = metadata.get("user_api_key_alias") or metadata.get("user_api_key_team_alias")
    if alias:
        tags["key_alias"] = str(alias)
    agent = (metadata.get("requester_metadata") or {}).get("agent_id") or metadata.get("agent_id")
    if agent:
        tags["agent_id"] = str(agent)
    tags.update({f"tag:{t}": "1" for t in request_tags if isinstance(t, str)})

    params = {
        k: v for k, v in model_parameters.items() if k in ("temperature", "max_tokens", "top_p")
    }
    messages = normalise_messages(item.get("messages"))
    return RequestRecord(
        ts=to_datetime(start if start is not None else item.get("startTime")),
        model=str(model),
        provider=item.get("custom_llm_provider"),
        messages=messages,
        tools=normalise_tools(model_parameters.get("tools") or model_parameters.get("functions")),
        params=params,
        response_content=content,
        response_tool_calls=tool_calls,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cached_tokens=cached,
        reasoning_tokens=reasoning,
        first_token_ms=(first - start) * 1000 if streaming and first and start else None,
        total_ms=(end - start) * 1000 if end is not None and start is not None else None,
        streaming=streaming,
        status="error" if item.get("status") == "failure" else "ok",
        external_id=str(item["id"]) if item.get("id") else None,
        trace_id=item.get("trace_id"),
        workload=_workload(metadata, request_tags),
        tags=tags,
        metadata_only=not messages,
    )


def parse_litellm(payload: Any) -> tuple[list[RequestRecord], list[str]]:
    """Parse a list of payloads (one ``generic_api`` batch) or a single payload."""
    items = payload if isinstance(payload, list) else [payload]
    records: list[RequestRecord] = []
    problems: list[str] = []
    for index, item in enumerate(items):
        try:
            record = parse_litellm_item(item)
        except RecordError as error:
            problems.append(f"[{index}]: {error}")
            continue
        if record is not None:
            records.append(record)
    return records, problems
