"""Vertex AI request-response logs, exported from their BigQuery table as newline-delimited JSON.

The table's columns, from Google's request-response logging documentation: ``endpoint``,
``deployed_model_id``, ``logging_time``, ``request_id``, ``request_payload``,
``response_payload``, ``model``, ``model_version``, ``api_method``, ``full_request``,
``full_response``, ``metadata`` and ``otel_log``. For Gemini, ``full_request`` holds the
``GenerateContentRequest`` (``contents``, ``systemInstruction``, ``tools``, ``generationConfig``,
``labels``) and ``full_response`` the ``GenerateContentResponse`` (``candidates``,
``usageMetadata``, ``modelVersion``). Partner models (Claude on Vertex) log their own bodies in
``request_payload`` and ``response_payload``; those are read as Anthropic messages.

JSON columns may arrive as objects or as JSON text, and ``request_payload`` as one string or a
list of strings (the older endpoint log); both are accepted. What is assumed: the documentation
says only that ``metadata`` "contains the request latency", so any key in it naming a latency is
read, as a duration (``"1.25s"``) or as milliseconds.

``labels`` become tags and a ``workload`` label names the workload. Output tokens are candidate
plus thinking tokens; input tokens include cached content.
"""

from __future__ import annotations

import json
from typing import Any

from modelsure.importers.bedrock import anthropic_answer, anthropic_messages, anthropic_usage
from modelsure.importers.registry import Importer, register
from modelsure.ingest import modality
from modelsure.ingest.record import (
    Message,
    RecordError,
    RequestRecord,
    ToolCall,
    arguments_json,
    as_float,
    as_int,
    as_object,
    normalise_tools,
    to_datetime,
)

_MEDIA = ("image", "video", "audio")


def is_vertex_row(item: dict[str, Any]) -> bool:
    if "full_request" in item or "full_response" in item:
        return True
    return "request_payload" in item and ("deployed_model_id" in item or "logging_time" in item)


def _json(value: Any) -> Any:
    if isinstance(value, list) and len(value) == 1:
        value = value[0]
    if isinstance(value, str) and value.lstrip()[:1] in ("{", "["):
        try:
            return json.loads(value)
        except ValueError as error:
            raise RecordError(f"a JSON column is not valid JSON: {value[:60]}") from error
    return value


def _media(part: dict[str, Any]) -> dict[str, Any] | None:
    for key, location in (("inlineData", "data"), ("fileData", "fileUri")):
        data = part.get(key)
        if isinstance(data, dict):
            mime = str(data.get("mimeType") or "")
            kind = next((k for k in _MEDIA if mime.startswith(k)), "file")
            reference: dict[str, Any] = {"type": kind, "mime": mime or None}
            if key == "fileData":
                reference["url"] = str(data.get(location) or "")
            else:
                reference["bytes"] = len(str(data.get(location) or "")) * 3 // 4
            return reference
    return None


def _parts(parts: Any) -> tuple[str, list[dict[str, Any]], list[ToolCall], list[Message]]:
    """Text, media, tool calls and tool results in one Gemini ``Content``."""
    texts: list[str] = []
    media: list[dict[str, Any]] = []
    calls: list[ToolCall] = []
    results: list[Message] = []
    for part in parts if isinstance(parts, list) else []:
        if not isinstance(part, dict) or part.get("thought"):
            continue
        call = part.get("functionCall")
        answer = part.get("functionResponse")
        if "text" in part:
            texts.append(str(part["text"]))
        elif isinstance(call, dict):
            calls.append(
                {
                    "id": str(call.get("id") or call.get("name")),
                    "name": str(call.get("name") or ""),
                    "arguments": arguments_json(call.get("args")),
                }
            )
        elif isinstance(answer, dict):
            results.append(
                {
                    "role": "tool",
                    "tool_call_id": str(answer.get("id") or answer.get("name")),
                    "content": arguments_json(answer.get("response")),
                }
            )
        else:
            reference = _media(part)
            if reference is not None:
                media.append(reference)
                texts.append(f"[{reference['type']}]")
    return "".join(texts), media, calls, results


def _messages(request: dict[str, Any]) -> list[Message]:
    messages: list[Message] = []
    system = request.get("systemInstruction") or request.get("system_instruction")
    if system:
        text = system if isinstance(system, str) else _parts(as_object(system).get("parts"))[0]
        messages.append({"role": "system", "content": text})
    for content in request.get("contents") or []:
        if not isinstance(content, dict):
            raise RecordError("each item in 'contents' must be an object")
        text, media, calls, results = _parts(content.get("parts"))
        messages.extend(results)
        if text or media or calls:
            role = "assistant" if content.get("role") == "model" else "user"
            message: Message = {"role": role, "content": text}
            if media:
                message["media"] = media
            if calls:
                message["tool_calls"] = calls
            messages.append(message)
    return messages


def _params(config: dict[str, Any]) -> dict[str, Any]:
    params: dict[str, Any] = {
        "temperature": config.get("temperature"),
        "max_tokens": config.get("maxOutputTokens"),
        "top_p": config.get("topP"),
    }
    if config.get("responseMimeType") == "application/json":
        params["response_format"] = {"type": "json_object"}
    wanted = config.get("responseModalities")
    if isinstance(wanted, list):
        params["modalities"] = [str(m).lower() for m in wanted]
    return {key: value for key, value in params.items() if value is not None}


def _latency_ms(metadata: dict[str, Any]) -> float | None:
    for key, value in metadata.items():
        if "latency" not in key.lower():
            continue
        if isinstance(value, str) and value.endswith("s"):
            seconds = as_float(value.removesuffix("s"))
            return None if seconds is None else seconds * 1000
        return as_float(value)
    return None


def _logging_time(value: Any) -> Any:
    """BigQuery writes timestamps as ``2026-11-30 09:00:01.123 UTC``."""
    if isinstance(value, str) and value.endswith(" UTC"):
        return value.removesuffix(" UTC").replace(" ", "T") + "+00:00"
    return value


def _model(row: dict[str, Any], response: dict[str, Any]) -> str:
    model = str(row.get("model") or response.get("modelVersion") or "")
    return model.rsplit("/", 1)[-1]


def parse_vertex_row(item: Any) -> RequestRecord:
    """One logged request as a record."""
    if not isinstance(item, dict):
        raise RecordError("each row must be an object")
    request = as_object(_json(item.get("full_request")))
    response = as_object(_json(item.get("full_response")))
    model = _model(item, response)
    if not model:
        raise RecordError("'model' is required (or 'modelVersion' in 'full_response')")
    tags: dict[str, str] = {}
    content: str | None = None
    calls: list[ToolCall] | None = None
    if request or response:
        messages = _messages(request)
        tools = normalise_tools(
            [
                declaration
                for tool in request.get("tools") or []
                for declaration in as_object(tool).get("functionDeclarations") or []
                if isinstance(declaration, dict)
            ]
        )
        params = _params(as_object(request.get("generationConfig")))
        candidate = as_object((response.get("candidates") or [{}])[0])
        if candidate:
            text, _, found, _ = _parts(as_object(candidate.get("content")).get("parts"))
            content, calls = (text if text or not found else None), (found or None)
            if candidate.get("finishReason"):
                tags["finish_reason"] = str(candidate["finishReason"])
        usage = as_object(response.get("usageMetadata"))
        thoughts = as_int(usage.get("thoughtsTokenCount"))
        input_tokens = as_int(usage.get("promptTokenCount"))
        output_tokens = as_int(usage.get("candidatesTokenCount")) + thoughts
        cached = as_int(usage.get("cachedContentTokenCount"))
        labels = as_object(request.get("labels"))
    else:
        body = as_object(_json(item.get("request_payload")))
        answer = as_object(_json(item.get("response_payload")))
        messages = anthropic_messages(body) if "messages" in body else []
        tools = normalise_tools(body.get("tools"))
        params = {k: body[k] for k in ("temperature", "max_tokens", "top_p") if k in body}
        content, calls = anthropic_answer(answer)
        input_tokens, output_tokens, cached = anthropic_usage(as_object(answer.get("usage")))
        thoughts = 0
        labels = {}
    tags.update({str(k): str(v) for k, v in labels.items() if k != "workload"})
    for key, column in (
        ("vertex_endpoint", "endpoint"),
        ("vertex_model_version", "model_version"),
        ("vertex_api_method", "api_method"),
    ):
        if item.get(column):
            tags[key] = str(item[column])
    record = RequestRecord(
        ts=to_datetime(_logging_time(item.get("logging_time"))),
        model=model,
        provider="vertex_ai",
        messages=messages or None,
        tools=tools,
        params=params,
        response_content=content,
        response_tool_calls=calls,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cached_tokens=cached,
        reasoning_tokens=thoughts,
        total_ms=_latency_ms(as_object(_json(item.get("metadata")))),
        streaming="stream" in str(item.get("api_method") or "").lower(),
        external_id=str(item["request_id"]) if item.get("request_id") not in (None, "") else None,
        workload=str(labels["workload"]) if labels.get("workload") else None,
        tags=tags,
        metadata_only=not messages or (content is None and not calls),
    )
    modality.classify(record)
    return record


register(
    Importer(
        name="vertex",
        description="Vertex AI request-response logs exported from BigQuery (beta)",
        sniff=is_vertex_row,
        parse_item=parse_vertex_row,
        beta=True,
    )
)
