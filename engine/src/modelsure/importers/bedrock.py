"""AWS Bedrock model invocation logs, as Bedrock delivers them to S3 or CloudWatch Logs.

Each record is one JSON object with ``schemaType: "ModelInvocationLog"``, the ``operation``
(``Converse``, ``ConverseStream``, ``InvokeModel``, ``InvokeModelWithResponseStream``), the
``modelId``, ``requestId``, ``requestMetadata`` and the bodies under ``input.inputBodyJson`` and
``output.outputBodyJson``. S3 delivery writes gzipped JSON Lines under
``AWSLogs/<account>/BedrockModelInvocationLogs/``, so a folder or ``s3://`` prefix imports as is.
CloudWatch exports that wrap each record as a JSON string in ``message`` are unwrapped first.

Bodies are read in four shapes: Converse (also what Amazon Nova takes through ``InvokeModel``),
Anthropic messages (``anthropic_version``), OpenAI chat completions, and single-prompt models
(Titan ``inputText``, Meta and Mistral ``prompt``). A prompt that still carries a model's chat
template (``[INST]``, ``<|begin_of_text|>``) cannot be replayed to another model, so those calls,
and calls whose body Bedrock moved to a separate S3 object (over 100 KB, or binary), keep their
metadata only. Embedding and rerank calls are not model answers and are skipped.

Token counts come from the log record (``inputTokenCount`` plus any cache reads and writes),
falling back to the body's ``usage``. ``requestMetadata`` becomes tags; its ``workload`` key names
the workload. An ARN model id is shortened to its last part (the inference profile or model id).
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from typing import Any

from modelsure.importers.registry import Importer, Located, register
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
    normalise_messages,
    normalise_tool_calls,
    normalise_tools,
    text_of,
    to_datetime,
)

SCHEMA = "ModelInvocationLog"
_NOT_ANSWERS = re.compile(r"embed|rerank", re.IGNORECASE)
_TEMPLATE = re.compile(r"<\|[a-z_]+\|>|\[INST\]|<s>|\n\nHuman:", re.IGNORECASE)


def is_bedrock_log(item: dict[str, Any]) -> bool:
    """A log record, a CloudWatch event wrapping one, or a CloudWatch export of such events."""
    if item.get("schemaType") == SCHEMA:
        return True
    events = item.get("events")
    first = events[0] if isinstance(events, list) and events else item
    message = first.get("message") if isinstance(first, dict) else None
    return isinstance(message, str) and f'"schemaType":"{SCHEMA}"' in message.replace(" ", "")


def unwrap_cloudwatch(items: Iterator[Located]) -> Iterator[Located]:
    """Records exported from CloudWatch Logs carry the log record as a JSON string."""
    for location, item in items:
        if isinstance(item, dict) and "schemaType" not in item:
            events = item.get("events")
            for event in events if isinstance(events, list) else [item]:
                message = event.get("message") if isinstance(event, dict) else None
                if not isinstance(message, str):
                    yield location, event
                    continue
                try:
                    yield location, json.loads(message)
                except ValueError:
                    yield location, RecordError("the CloudWatch 'message' is not valid JSON")
            continue
        yield location, item


# ---- Converse (and Amazon Nova) ---------------------------------------------------------


def _converse_media(block: dict[str, Any]) -> dict[str, Any] | None:
    for kind in ("image", "document", "video", "audio"):
        if isinstance(block.get(kind), dict):
            body = block[kind]
            source = as_object(body.get("source"))
            reference: dict[str, Any] = {"type": "file" if kind == "document" else kind}
            uri = as_object(source.get("s3Location")).get("uri")
            if uri:
                reference["url"] = str(uri)
            if body.get("format"):
                reference["format"] = str(body["format"])
            return reference
    return None


def _converse_messages(body: dict[str, Any]) -> list[Message]:
    messages: list[Message] = []
    system = body.get("system")
    if system:
        text = "\n\n".join(text_of(block) for block in system) if isinstance(system, list) else ""
        messages.append({"role": "system", "content": text or text_of(system)})
    for raw in body.get("messages") or []:
        if not isinstance(raw, dict) or "role" not in raw:
            raise RecordError("each message in 'messages' needs a 'role'")
        blocks = raw.get("content")
        blocks = blocks if isinstance(blocks, list) else [{"text": text_of(blocks)}]
        texts: list[str] = []
        media: list[dict[str, Any]] = []
        calls: list[ToolCall] = []
        for block in blocks:
            if not isinstance(block, dict):
                continue
            if "text" in block:
                texts.append(str(block["text"]))
            elif isinstance(block.get("toolUse"), dict):
                use = block["toolUse"]
                calls.append(
                    {
                        "id": use.get("toolUseId"),
                        "name": str(use.get("name") or ""),
                        "arguments": arguments_json(use.get("input")),
                    }
                )
            elif isinstance(block.get("toolResult"), dict):
                result = block["toolResult"]
                parts = result.get("content")
                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": str(result.get("toolUseId") or ""),
                        "content": "".join(
                            text_of(p) or arguments_json(p.get("json"))
                            for p in (parts if isinstance(parts, list) else [])
                            if isinstance(p, dict)
                        ),
                    }
                )
            else:
                reference = _converse_media(block)
                if reference is not None:
                    media.append(reference)
                    texts.append(f"[{reference['type']}]")
        if not (texts or media or calls):
            continue
        message: Message = {"role": str(raw["role"]), "content": "".join(texts)}
        if media:
            message["media"] = media
        if calls:
            message["tool_calls"] = calls
        messages.append(message)
    return messages


def _converse_answer(out: dict[str, Any]) -> tuple[str | None, list[ToolCall] | None]:
    message = as_object(as_object(out.get("output")).get("message"))
    if not message:
        return None, None
    answer = _converse_messages({"messages": [message]})
    if not answer:
        return "", None
    return answer[0]["content"], answer[0].get("tool_calls")


def _converse_tools(body: dict[str, Any]) -> list[dict[str, Any]] | None:
    tools = []
    for tool in as_object(body.get("toolConfig")).get("tools") or []:
        spec = as_object(as_object(tool).get("toolSpec"))
        if spec.get("name"):
            schema = as_object(spec.get("inputSchema")).get("json")
            tools.append({**spec, "parameters": schema})
    return normalise_tools(tools)


def _converse_stream(chunks: list[Any]) -> dict[str, Any]:
    """Fold ConverseStream events into the body a non-streaming Converse call returns."""
    blocks: dict[int, dict[str, Any]] = {}
    folded: dict[str, Any] = {}
    for chunk in chunks:
        chunk = as_object(chunk)
        start = as_object(chunk.get("contentBlockStart"))
        delta = as_object(chunk.get("contentBlockDelta"))
        if start:
            use = as_object(as_object(start.get("start")).get("toolUse"))
            blocks[as_int(start.get("contentBlockIndex"))] = {"toolUse": {**use, "input": ""}}
        elif delta:
            block = blocks.setdefault(as_int(delta.get("contentBlockIndex")), {"text": ""})
            change = as_object(delta.get("delta"))
            if "text" in change and "text" in block:
                block["text"] += str(change["text"])
            elif "toolUse" in change and "toolUse" in block:
                block["toolUse"]["input"] += str(as_object(change["toolUse"]).get("input") or "")
        elif "messageStop" in chunk:
            folded["stopReason"] = as_object(chunk["messageStop"]).get("stopReason")
        elif "metadata" in chunk:
            folded.update(as_object(chunk["metadata"]))
    content = [blocks[index] for index in sorted(blocks)]
    folded["output"] = {"message": {"role": "assistant", "content": content}}
    return folded


# ---- Anthropic messages (also used for Claude on Vertex AI) -----------------------------


def _anthropic_content(
    content: Any,
) -> tuple[str, list[dict[str, Any]], list[ToolCall], list[Message]]:
    """Text, media references, tool calls and tool results in one Anthropic message."""
    if not isinstance(content, list):
        return text_of(content), [], [], []
    texts: list[str] = []
    media: list[dict[str, Any]] = []
    calls: list[ToolCall] = []
    results: list[Message] = []
    for block in content:
        if not isinstance(block, dict):
            continue
        kind = block.get("type")
        if kind == "text":
            texts.append(str(block.get("text") or ""))
        elif kind == "tool_use":
            calls.append(
                {
                    "id": block.get("id"),
                    "name": str(block.get("name") or ""),
                    "arguments": arguments_json(block.get("input")),
                }
            )
        elif kind == "tool_result":
            results.append(
                {
                    "role": "tool",
                    "tool_call_id": str(block.get("tool_use_id") or ""),
                    "content": text_of(block.get("content")),
                }
            )
        elif kind in ("image", "document"):
            source = as_object(block.get("source"))
            reference = {"type": "image" if kind == "image" else "file"}
            if source.get("url"):
                reference["url"] = str(source["url"])
            media.append(reference)
            texts.append(f"[{reference['type']}]")
    return "".join(texts), media, calls, results


def anthropic_messages(body: dict[str, Any]) -> list[Message]:
    """An Anthropic messages request body as OpenAI-shaped messages."""
    messages: list[Message] = []
    if body.get("system"):
        messages.append({"role": "system", "content": text_of(body["system"])})
    for raw in body.get("messages") or []:
        if not isinstance(raw, dict) or "role" not in raw:
            raise RecordError("each message in 'messages' needs a 'role'")
        text, media, calls, results = _anthropic_content(raw.get("content"))
        messages.extend(results)
        if text or media or calls or not results:
            message: Message = {"role": str(raw["role"]), "content": text}
            if media:
                message["media"] = media
            if calls:
                message["tool_calls"] = calls
            messages.append(message)
    return messages


def anthropic_answer(out: dict[str, Any]) -> tuple[str | None, list[ToolCall] | None]:
    if "content" not in out:
        return None, None
    text, _, calls, _ = _anthropic_content(out.get("content"))
    return text, calls or None


def anthropic_usage(usage: dict[str, Any]) -> tuple[int, int, int]:
    """``(input including cache, output, cache reads)`` from an Anthropic ``usage`` object."""
    cached = as_int(usage.get("cache_read_input_tokens"))
    written = as_int(usage.get("cache_creation_input_tokens"))
    return (
        as_int(usage.get("input_tokens")) + cached + written,
        as_int(usage.get("output_tokens")),
        cached,
    )


def _anthropic_stream(chunks: list[Any]) -> dict[str, Any]:
    """Fold Anthropic stream events into the body a non-streaming call returns."""
    blocks: dict[int, dict[str, Any]] = {}
    folded: dict[str, Any] = {"usage": {}}
    for chunk in chunks:
        chunk = as_object(chunk)
        kind = chunk.get("type")
        if kind == "message_start":
            folded["usage"].update(as_object(as_object(chunk.get("message")).get("usage")))
        elif kind == "content_block_start":
            block = dict(as_object(chunk.get("content_block")))
            if block.get("type") == "tool_use":
                block["input"] = ""
            blocks[as_int(chunk.get("index"))] = block
        elif kind == "content_block_delta":
            block = blocks.setdefault(as_int(chunk.get("index")), {"type": "text", "text": ""})
            delta = as_object(chunk.get("delta"))
            if delta.get("type") == "text_delta":
                block["text"] = str(block.get("text") or "") + str(delta.get("text") or "")
            elif delta.get("type") == "input_json_delta":
                block["input"] = str(block.get("input") or "") + str(
                    delta.get("partial_json") or ""
                )
        elif kind == "message_delta":
            folded["usage"].update(as_object(chunk.get("usage")))
            folded["stop_reason"] = as_object(chunk.get("delta")).get("stop_reason")
        metrics = chunk.get("amazon-bedrock-invocationMetrics")
        if isinstance(metrics, dict):
            folded["metrics"] = metrics
    folded["content"] = [blocks[index] for index in sorted(blocks)]
    return folded


# ---- single prompt models (Titan, Meta, Mistral, Cohere) --------------------------------


def _prompt_answer(out: Any) -> str | None:
    chunks = out if isinstance(out, list) else [out]
    pieces: list[str] = []
    for chunk in chunks:
        chunk = as_object(chunk)
        results = chunk.get("results") or chunk.get("outputs") or chunk.get("generations")
        first = as_object(results[0]) if isinstance(results, list) and results else {}
        piece = (
            chunk.get("generation")
            or chunk.get("outputText")
            or chunk.get("completion")
            or first.get("outputText")
            or first.get("text")
        )
        if piece is not None:
            pieces.append(str(piece))
    return "".join(pieces) if pieces else None


# ---- the record -------------------------------------------------------------------------


def _model_id(value: Any) -> str:
    model = str(value or "")
    if model.startswith("arn:"):
        model = model.rsplit("/", 1)[-1]
    return model


def _params(body: dict[str, Any]) -> dict[str, Any]:
    config = as_object(body.get("inferenceConfig"))
    params = {
        "temperature": body.get("temperature", config.get("temperature")),
        "max_tokens": body.get("max_tokens")
        or config.get("maxTokens")
        or config.get("max_new_tokens"),
        "top_p": body.get("top_p", config.get("topP")),
    }
    return {key: value for key, value in params.items() if value is not None}


def parse_bedrock_log(item: Any) -> RequestRecord | None:
    """One invocation log record as a record; ``None`` for embedding and rerank calls."""
    if not isinstance(item, dict) or item.get("schemaType") != SCHEMA:
        raise RecordError(f"expected a Bedrock invocation log record (schemaType '{SCHEMA}')")
    model = _model_id(item.get("modelId"))
    if not model:
        raise RecordError("'modelId' is required")
    operation = str(item.get("operation") or "")
    if _NOT_ANSWERS.search(model) or _NOT_ANSWERS.search(operation):
        return None
    source_in = as_object(item.get("input"))
    source_out = as_object(item.get("output"))
    body = source_in.get("inputBodyJson")
    body = body if isinstance(body, dict) else {}
    out = source_out.get("outputBodyJson")
    streaming = operation.endswith("Stream") or isinstance(out, list)
    if isinstance(out, dict) and "embedding" in out:
        return None

    messages: list[Message] | None = None
    tools = None
    content: str | None = None
    calls: list[ToolCall] | None = None
    usage_in = usage_out = cached = 0
    total_ms = first_ms = None
    status_reason: Any = None
    hint = "image" if isinstance(out, dict) and "images" in out else None

    if "anthropic_version" in body or (isinstance(out, list) and _is_anthropic_stream(out)):
        answer = _anthropic_stream(out) if isinstance(out, list) else as_object(out)
        messages = anthropic_messages(body)
        tools = normalise_tools(body.get("tools"))
        content, calls = anthropic_answer(answer)
        usage_in, usage_out, cached = anthropic_usage(as_object(answer.get("usage")))
        metrics = as_object(answer.get("metrics"))
        total_ms = as_float(metrics.get("invocationLatency"))
        first_ms = as_float(metrics.get("firstByteLatency"))
        status_reason = answer.get("stop_reason")
    elif "messages" in body and isinstance(out, dict) and "choices" in out:
        messages = normalise_messages(body["messages"])
        tools = normalise_tools(body.get("tools"))
        choice = as_object((out.get("choices") or [{}])[0])
        message = as_object(choice.get("message"))
        content = None if message.get("content") is None else text_of(message["content"])
        calls = normalise_tool_calls(message.get("tool_calls"))
        usage = as_object(out.get("usage"))
        usage_in, usage_out = (
            as_int(usage.get("prompt_tokens")),
            as_int(usage.get("completion_tokens")),
        )
        cached = as_int(as_object(usage.get("prompt_tokens_details")).get("cached_tokens"))
    elif "messages" in body or operation.startswith("Converse"):
        answer = _converse_stream(out) if isinstance(out, list) else as_object(out)
        messages = _converse_messages(body)
        tools = _converse_tools(body)
        content, calls = _converse_answer(answer)
        usage = as_object(answer.get("usage"))
        cached = as_int(usage.get("cacheReadInputTokens"))
        usage_in = (
            as_int(usage.get("inputTokens")) + cached + as_int(usage.get("cacheWriteInputTokens"))
        )
        usage_out = as_int(usage.get("outputTokens"))
        total_ms = as_float(as_object(answer.get("metrics")).get("latencyMs"))
        status_reason = answer.get("stopReason")
    else:
        prompt = body.get("inputText") or body.get("prompt")
        if isinstance(prompt, str) and prompt and not _TEMPLATE.search(prompt):
            messages = [{"role": "user", "content": prompt}]
        content = _prompt_answer(out) if out is not None else None

    log_cached = as_int(source_in.get("cacheReadInputTokenCount"))
    log_in = (
        as_int(source_in.get("inputTokenCount"))
        + log_cached
        + as_int(source_in.get("cacheWriteInputTokenCount"))
    )
    moved = bool(source_in.get("inputBodyS3Path") or source_out.get("outputBodyS3Path"))
    metadata = as_object(item.get("requestMetadata"))
    tags = {str(k): str(v) for k, v in metadata.items() if k != "workload" and v is not None}
    for key, value in (
        ("aws_region", item.get("region")),
        ("principal", as_object(item.get("identity")).get("arn")),
        ("bedrock_operation", operation),
        (
            "bedrock_model_arn",
            item.get("modelId") if str(item.get("modelId")).startswith("arn:") else None,
        ),
        ("stop_reason", status_reason),
    ):
        if value:
            tags[key] = str(value)
    failed = bool(item.get("errorCode") or source_out.get("errorCode"))
    record = RequestRecord(
        ts=to_datetime(item.get("timestamp")),
        model=model,
        provider="bedrock",
        messages=messages or None,
        tools=tools,
        params=_params(body),
        response_content=content,
        response_tool_calls=calls,
        input_tokens=log_in or usage_in,
        output_tokens=as_int(source_out.get("outputTokenCount")) or usage_out,
        cached_tokens=log_cached or cached,
        first_token_ms=first_ms if streaming else None,
        total_ms=total_ms,
        streaming=streaming,
        status="error" if failed else "ok",
        external_id=str(item["requestId"]) if item.get("requestId") else None,
        workload=str(metadata["workload"]) if metadata.get("workload") else None,
        tags=tags,
        metadata_only=moved or not messages or (content is None and not calls),
    )
    modality.classify(record, hint)
    return record


def _is_anthropic_stream(chunks: list[Any]) -> bool:
    return any(as_object(chunk).get("type") == "message_start" for chunk in chunks)


register(
    Importer(
        name="bedrock",
        description="AWS Bedrock model invocation logs (S3 or CloudWatch Logs delivery)",
        sniff=is_bedrock_log,
        parse_item=parse_bedrock_log,
        combine=unwrap_cloudwatch,
    )
)
