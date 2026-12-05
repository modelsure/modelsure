"""LiteLLM: ``StandardLoggingPayload`` objects and rows of the ``LiteLLM_SpendLogs`` table.

Payloads arrive from the proxy's ``generic_api`` callback (a JSON list per batch), from bucket
logging (``s3``/``gcs_bucket`` callbacks write one payload per object) and from log files the
proxy wrote. Spend-log rows come from a CSV or JSON export of the proxy's database; their
request and answer are there only when the proxy runs with ``store_prompts_in_spend_logs``.

Workload names follow the docs: ``metadata.workload``, else a ``workload:<name>`` tag, else the
first tag the caller set (``metadata.tags``). Tags LiteLLM adds by itself, such as
``User-Agent: …``, never name a workload.

Chat and text completions are kept. Image, speech and transcription calls are kept as metadata
and marked as non-text, so their workloads say "not supported yet" instead of being tested.
Embeddings, reranking and moderation are not model answers and are skipped.
"""

from __future__ import annotations

import json
from datetime import datetime
from typing import Any

from modelsure import own_calls
from modelsure.ingest import modality
from modelsure.ingest.record import (
    RecordError,
    RequestRecord,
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
    "responses",
    "aresponses",
    "anthropic_messages",
    "generate_content",
    "agenerate_content",
}
_MEDIA_CALLS = {
    "image_generation": "image",
    "aimage_generation": "image",
    "image_edit": "image",
    "aimage_edit": "image",
    "speech": "audio",
    "aspeech": "audio",
    "transcription": "audio",
    "atranscription": "audio",
    "video_generation": "video",
    "avideo_generation": "video",
}

SKIPPED_NOT_A_CHAT = "not a chat or text call (embeddings, reranking, moderation)"


def _response_message(response: Any) -> tuple[str | None, list[dict[str, Any]] | None]:
    if isinstance(response, str):
        return response, None
    if not isinstance(response, dict):
        return None, None
    media = response.get("data")
    if isinstance(media, list) and media and isinstance(media[0], dict):
        first = media[0]
        return str(
            first.get("url") or ("data:image/png;base64," + str(first.get("b64_json")))
        ), None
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


def caller_tags(metadata: dict[str, Any], request_tags: Any) -> list[str]:
    """The tags the caller set, in order, without the ones LiteLLM adds by itself."""
    found: list[str] = []
    requester = as_object(metadata.get("requester_metadata"))
    for source in (request_tags, metadata.get("tags"), requester.get("tags")):
        for tag in source if isinstance(source, list) else []:
            if isinstance(tag, str) and tag.strip() and ": " not in tag and tag not in found:
                found.append(tag.strip())
    return found


def workload_name(metadata: dict[str, Any], tags: list[str]) -> str | None:
    """``metadata.workload``, else a ``workload:<name>`` tag, else the first tag."""
    requester = as_object(metadata.get("requester_metadata"))
    spend = as_object(metadata.get("spend_logs_metadata"))
    for source in (metadata, requester, spend):
        if source.get("workload"):
            return str(source["workload"])
    for tag in tags:
        if tag.startswith("workload:") and tag.removeprefix("workload:").strip():
            return tag.removeprefix("workload:").strip()
    return tags[0] if tags else None


def _seconds(value: Any) -> datetime | None:
    if value in (None, ""):
        return None
    try:
        return to_datetime(value)
    except RecordError:
        return None


def parse_litellm_item(item: Any) -> RequestRecord | None:
    """One payload as a record, ``None`` for calls that are not model answers."""
    if not isinstance(item, dict):
        raise RecordError("each payload must be an object")
    call_type = str(item.get("call_type") or "")
    media_kind = _MEDIA_CALLS.get(call_type)
    if call_type and call_type not in _CHAT_CALLS and media_kind is None:
        return None
    model = item.get("model") or item.get("model_group")
    if not model:
        raise RecordError("'model' is required")
    metadata = as_object(item.get("metadata"))
    model_parameters = as_object(item.get("model_parameters"))
    content, tool_calls = _response_message(item.get("response"))
    input_tokens, output_tokens, cached, reasoning = _usage(item)
    start = _seconds(item.get("startTime"))
    end = _seconds(item.get("endTime"))
    first = _seconds(item.get("completionStartTime"))
    streaming = bool(item.get("stream") or model_parameters.get("stream"))
    tag_list = caller_tags(metadata, item.get("request_tags"))

    tags: dict[str, str] = {}
    alias = metadata.get("user_api_key_alias") or metadata.get("user_api_key_team_alias")
    if alias:
        tags["key_alias"] = str(alias)
    requester = as_object(metadata.get("requester_metadata"))
    agent = requester.get("agent_id") or metadata.get("agent_id")
    if agent:
        tags["agent_id"] = str(agent)
    if item.get("model_group") and item.get("model_group") != model:
        tags["model_group"] = str(item["model_group"])
    tags.update({f"tag:{t}": "1" for t in tag_list})

    params = {
        k: v
        for k, v in model_parameters.items()
        if k in ("temperature", "max_tokens", "max_completion_tokens", "top_p", "response_format")
    }
    messages = normalise_messages(item.get("messages")) if item.get("messages") else None
    record = RequestRecord(
        ts=start or to_datetime(None),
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
        first_token_ms=_ms(start, first) if streaming else None,
        total_ms=_ms(start, end),
        streaming=streaming,
        status="error" if item.get("status") == "failure" else "ok",
        external_id=str(item["id"]) if item.get("id") else None,
        trace_id=item.get("trace_id"),
        workload=workload_name(metadata, tag_list),
        tags=tags,
        metadata_only=not messages,
    )
    modality.classify(record, media_kind)
    record.own_call = own_calls.is_own(item)
    return record


def _ms(start: datetime | None, end: datetime | None) -> float | None:
    if start is None or end is None:
        return None
    return max((end - start).total_seconds() * 1000, 0.0)


def parse_litellm(payload: Any) -> tuple[list[RequestRecord], list[str]]:
    """Parse a list of payloads (one ``generic_api`` batch) or a single payload."""
    records, problems, _ = parse_litellm_batch(payload)
    return records, problems


def parse_litellm_batch(payload: Any) -> tuple[list[RequestRecord], list[str], int]:
    """Like :func:`parse_litellm`, also counting the calls skipped as not chat or text."""
    items = payload if isinstance(payload, list) else [payload]
    records: list[RequestRecord] = []
    problems: list[str] = []
    skipped = 0
    for index, item in enumerate(items):
        try:
            record = parse_litellm_item(item)
        except RecordError as error:
            problems.append(f"[{index}]: {error}")
            continue
        if record is None:
            skipped += 1
        else:
            records.append(record)
    return records, problems, skipped


# ---- spend logs ------------------------------------------------------------------------

_SPEND_JSON_COLUMNS = ("metadata", "request_tags", "messages", "response", "proxy_server_request")


def is_spend_log_row(item: dict[str, Any]) -> bool:
    """A row of ``LiteLLM_SpendLogs``: it has ``request_id`` and the spend columns."""
    return "request_id" in item and ("spend" in item or "api_key" in item)


def parse_spend_log_row(item: Any) -> RequestRecord | None:
    """One ``LiteLLM_SpendLogs`` row (from CSV or JSON) as a record.

    JSON columns exported as text are decoded. When ``messages`` is empty (the proxy does not
    store prompts by default) the request body in ``proxy_server_request`` is used instead.
    """
    if not isinstance(item, dict):
        raise RecordError("each row must be an object")
    row = {
        key: _decoded(value) if key in _SPEND_JSON_COLUMNS else value for key, value in item.items()
    }
    request = as_object(row.get("proxy_server_request"))
    messages = row.get("messages") or request.get("messages")
    parameters = {
        k: request[k]
        for k in ("temperature", "max_tokens", "top_p", "stream", "tools", "response_format")
        if k in request
    }
    payload = {
        "id": row.get("request_id"),
        "call_type": row.get("call_type"),
        "model": row.get("model") or row.get("model_group"),
        "model_group": row.get("model_group"),
        "custom_llm_provider": row.get("custom_llm_provider") or None,
        "startTime": row.get("startTime"),
        "endTime": row.get("endTime"),
        "completionStartTime": row.get("completionStartTime"),
        "prompt_tokens": row.get("prompt_tokens"),
        "completion_tokens": row.get("completion_tokens"),
        "messages": messages if isinstance(messages, list | str) and messages else None,
        "response": row.get("response") or None,
        "metadata": row.get("metadata") or {},
        "request_tags": row.get("request_tags") or [],
        "model_parameters": parameters,
        "status": row.get("status"),
        "trace_id": row.get("session_id") or None,
    }
    record = parse_litellm_item(payload)
    if record is not None:
        record.own_call = record.own_call or own_calls.is_own(row)
    return record


def _decoded(value: Any) -> Any:
    if isinstance(value, str) and value.strip()[:1] in ("{", "["):
        try:
            return json.loads(value)
        except ValueError:
            return value
    return value
