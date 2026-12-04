"""LangSmith runs, exported as JSON or JSON Lines (one run per item, or ``{"runs": [...]}``).

Field names follow LangSmith's run data format: ``id``, ``trace_id``, ``parent_run_id``,
``run_type``, ``name``, ``start_time``, ``end_time``, ``first_token_time``, ``inputs``,
``outputs``, ``extra`` (``invocation_params``, ``metadata``), ``tags``, ``error``, ``status``,
``session_id`` and ``prompt_tokens``/``completion_tokens``/``total_tokens``.

Only ``llm`` runs are model calls; chains, tools, retrievers and the rest are skipped. Inputs are
read from ``inputs.messages`` (LangChain message dicts, in any of their three spellings: role and
content, ``type`` and content, or the serialised ``{"lc": 1, "kwargs": ...}`` form, and possibly
nested one list deep for a batch) or ``inputs.prompts``. Outputs from ``outputs.generations``,
``outputs.messages`` or ``outputs.output``. Token counts fall back to ``llm_output.token_usage``
and then to the message's ``usage_metadata``; the model to ``ls_model_name``, then the
invocation parameters.

The workload is ``extra.metadata.workload``; else, for a LangGraph step, ``<root>/<node>``, where
the root is the name of the trace's top run when it is in the export (or a ``session_name``
field); else the run's ``name``. Runs whose root comes later in the file wait for it.
"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import datetime
from typing import Any

from modelsure.importers.registry import Importer, Located, register
from modelsure.ingest import modality
from modelsure.ingest.record import (
    Message,
    RecordError,
    RequestRecord,
    ToolCall,
    arguments_json,
    as_int,
    as_object,
    normalise_messages,
    normalise_tools,
    text_of,
    to_datetime,
)

_ROLES = {"human": "user", "ai": "assistant", "system": "system", "tool": "tool"}
_ROLES.update(function="tool", AIMessageChunk="assistant", developer="system")
_ROOT = "_langsmith_root"
# Anthropic-style content parts that repeat what ``tool_calls`` and tool messages already say.
_CALL_PARTS = {"tool_use", "tool_result"}


def is_langsmith_run(item: dict[str, Any]) -> bool:
    return "run_type" in item and any(k in item for k in ("trace_id", "inputs", "dotted_order"))


def _root_id(run: dict[str, Any]) -> str | None:
    trace = run.get("trace_id")
    return str(trace) if trace else None


def attach_roots(items: Iterator[Located]) -> Iterator[Located]:
    """Give each ``llm`` run the name of its trace's top run, when the export has it."""
    roots: dict[str, str] = {}
    waiting: dict[str, list[Located]] = {}
    for location, item in items:
        if not isinstance(item, dict):
            yield location, item
            continue
        if not item.get("parent_run_id") and item.get("id") and item.get("name"):
            root = str(item["id"])
            roots[root] = str(item["name"])
            for held_location, held in waiting.pop(root, []):
                yield held_location, {**held, _ROOT: roots[root]}
        trace = _root_id(item)
        if item.get("run_type") != "llm" or not item.get("parent_run_id") or trace is None:
            yield location, item
        elif trace in roots:
            yield location, {**item, _ROOT: roots[trace]}
        else:
            waiting.setdefault(trace, []).append((location, item))
    for held in waiting.values():
        yield from held


def _tool_calls(message: dict[str, Any]) -> list[ToolCall] | None:
    calls: list[ToolCall] = []
    raw = message.get("tool_calls") or as_object(message.get("additional_kwargs")).get("tool_calls")
    for call in raw or []:
        call = as_object(call)
        function = as_object(call.get("function"), call)
        if function.get("name"):
            calls.append(
                {
                    "id": call.get("id"),
                    "name": str(function["name"]),
                    "arguments": arguments_json(function.get("args", function.get("arguments"))),
                }
            )
    return calls or None


def _message(raw: Any) -> Message:
    """One LangChain message, in any spelling, in the OpenAI chat shape."""
    if not isinstance(raw, dict):
        return {"role": "user", "content": text_of(raw)}
    body = as_object(raw.get("kwargs") or raw.get("data"), raw)
    kind = raw.get("role") or body.get("role") or body.get("type") or raw.get("type")
    if raw.get("lc") and isinstance(raw.get("id"), list):
        kind = body.get("type") or str(raw["id"][-1]).removesuffix("Message").lower()
    role = _ROLES.get(str(kind), str(kind or "user"))
    content = body.get("content")
    if isinstance(content, list):
        content = [p for p in content if as_object(p).get("type") not in _CALL_PARTS]
    message: Message = {"role": role, "content": content}
    calls = _tool_calls(body)
    if calls:
        message["tool_calls"] = calls
    if body.get("tool_call_id"):
        message["tool_call_id"] = str(body["tool_call_id"])
    return message


def _messages(inputs: dict[str, Any]) -> list[Message] | None:
    raw = inputs.get("messages")
    if isinstance(raw, list) and raw and isinstance(raw[0], list):
        raw = raw[0]
    if isinstance(raw, list) and raw:
        return normalise_messages([_message(m) for m in raw])
    prompts = inputs.get("prompts")
    if isinstance(prompts, list) and prompts and isinstance(prompts[0], str):
        return [{"role": "user", "content": prompts[0]}]
    return None


def _answer(outputs: dict[str, Any]) -> tuple[Message | None, str | None]:
    """The answer message (or text) from the run's outputs."""
    generations = outputs.get("generations")
    if isinstance(generations, list) and generations:
        first = generations[0][0] if isinstance(generations[0], list) else generations[0]
        first = as_object(first)
        if first.get("message"):
            return _message(first["message"]), None
        return None, None if first.get("text") is None else str(first["text"])
    messages = outputs.get("messages")
    if isinstance(messages, list) and messages:
        return _message(messages[-1]), None
    output = outputs.get("output")
    if isinstance(output, dict):
        return _message(output), None
    return None, None if output is None else text_of(output)


def _usage(
    run: dict[str, Any], outputs: dict[str, Any], answer: dict[str, Any]
) -> tuple[int, int, int, int]:
    """``(input including cache, output, cache reads, reasoning)``."""
    usage = as_object(answer.get("usage_metadata"))
    token_usage = as_object(as_object(outputs.get("llm_output")).get("token_usage"))
    cached = as_int(as_object(usage.get("input_token_details")).get("cache_read")) or as_int(
        as_object(token_usage.get("prompt_tokens_details")).get("cached_tokens")
    )
    reasoning = as_int(as_object(usage.get("output_token_details")).get("reasoning"))
    return (
        as_int(run.get("prompt_tokens"))
        or as_int(token_usage.get("prompt_tokens"))
        or as_int(usage.get("input_tokens")),
        as_int(run.get("completion_tokens"))
        or as_int(token_usage.get("completion_tokens"))
        or as_int(usage.get("output_tokens")),
        cached,
        reasoning,
    )


def _time(value: Any) -> datetime | None:
    return None if value in (None, "") else to_datetime(value)


def _ms(start: datetime, end: datetime | None) -> float | None:
    return None if end is None else max((end - start).total_seconds() * 1000, 0.0)


def parse_langsmith_run(item: Any) -> RequestRecord | None:
    """One ``llm`` run as a record; ``None`` for every other kind of run."""
    if not isinstance(item, dict):
        raise RecordError("each run must be an object")
    if item.get("run_type") != "llm":
        return None
    extra = as_object(item.get("extra"))
    metadata = as_object(extra.get("metadata"))
    invocation = as_object(extra.get("invocation_params"))
    outputs = as_object(item.get("outputs"))
    answer, text = _answer(outputs)
    model = (
        metadata.get("ls_model_name")
        or invocation.get("model")
        or invocation.get("model_name")
        or invocation.get("model_id")
        or as_object(outputs.get("llm_output")).get("model_name")
    )
    if not model:
        raise RecordError("no model name in 'extra.metadata.ls_model_name' or the invocation")
    start = _time(item.get("start_time"))
    if start is None:
        raise RecordError("'start_time' is required")
    first = _time(item.get("first_token_time"))
    messages = _messages(as_object(item.get("inputs")))
    content = text
    calls = None
    if answer is not None:
        normalised = normalise_messages([answer]) or [{}]
        content = None if answer.get("content") is None else normalised[0].get("content")
        calls = normalised[0].get("tool_calls")
    input_tokens, output_tokens, cached, reasoning = _usage(item, outputs, _usage_source(outputs))
    node = metadata.get("langgraph_node")
    prefix = item.get(_ROOT) or item.get("session_name")
    workload = metadata.get("workload") or (
        f"{prefix}/{node}" if node and prefix else item.get("name")
    )
    tags = {f"tag:{tag}": "1" for tag in item.get("tags") or [] if isinstance(tag, str)}
    for key, value in (
        ("langgraph_node", node),
        ("thread_id", metadata.get("thread_id")),
        ("session_id", item.get("session_id")),
    ):
        if value:
            tags[key] = str(value)
    failed = bool(item.get("error")) or item.get("status") == "error"
    record = RequestRecord(
        ts=start,
        model=str(model),
        provider=str(metadata["ls_provider"]) if metadata.get("ls_provider") else None,
        messages=messages,
        tools=normalise_tools(invocation.get("tools")),
        params={
            key: invocation[key]
            for key in ("temperature", "max_tokens", "top_p", "response_format")
            if invocation.get(key) is not None
        },
        response_content=content,
        response_tool_calls=calls,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cached_tokens=cached,
        reasoning_tokens=reasoning,
        first_token_ms=_ms(start, first),
        total_ms=_ms(start, _time(item.get("end_time"))),
        streaming=first is not None or bool(invocation.get("stream")),
        status="error" if failed else "ok",
        external_id=str(item["id"]) if item.get("id") else None,
        trace_id=_root_id(item),
        workload=str(workload) if workload else None,
        tags=tags,
        metadata_only=not messages or (content is None and not calls),
    )
    modality.classify(record)
    return record


def _usage_source(outputs: dict[str, Any]) -> dict[str, Any]:
    """The raw answer message, where ``usage_metadata`` lives."""
    generations = outputs.get("generations")
    if isinstance(generations, list) and generations:
        first = generations[0][0] if isinstance(generations[0], list) else generations[0]
        message = as_object(as_object(first).get("message"))
        return as_object(message.get("kwargs") or message.get("data"), message)
    return {}


register(
    Importer(
        name="langsmith",
        description="LangSmith runs, exported as JSON or JSON Lines (beta)",
        sniff=is_langsmith_run,
        parse_item=parse_langsmith_run,
        combine=attach_roots,
        beta=True,
    )
)
