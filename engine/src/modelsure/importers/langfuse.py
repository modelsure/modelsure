"""Langfuse exports: observations, and traces that carry their observations.

Read as the Langfuse UI exports them (JSON or JSON Lines) and as the public API returns them
(``{"data": [...]}`` of observations, or of traces that include their ``observations``). A
single trace saved on its own is read as its observations alone, without the trace's name and
tags. Field names are camelCase as in the API; the snake_case spelling of blob storage exports
is accepted too.

Only ``GENERATION`` observations are model calls; spans, events and the rest are skipped. A
generation's ``input`` is a list of chat messages, ``{"messages": [...], "tools": [...]}`` or a
string; its ``output`` a message, a chat completion or a string. Usage is read from
``usageDetails`` (else ``usage``, else ``promptTokens``/``completionTokens``). What is assumed:
Langfuse's integrations report cache reads and reasoning as separate ``input_*``/``cache_*`` and
``output_*`` keys beside ``input`` and ``output``; they are added back unless ``total`` shows they
were already included.

The workload is ``metadata.workload``, else the trace's name (when the trace was in the export),
else the observation's ``name``. Trace tags become ``tag:<name>`` tags.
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
    as_int,
    as_object,
    normalise_messages,
    normalise_tool_calls,
    normalise_tools,
    text_of,
    to_datetime,
)

_TYPES = {"GENERATION", "SPAN", "EVENT", "AGENT", "TOOL", "CHAIN", "RETRIEVER", "EMBEDDING"}
_TRACE = "_langfuse_trace"


def _get(item: dict[str, Any], camel: str, snake: str) -> Any:
    return item.get(camel, item.get(snake))


#: Fields only a Langfuse observation has, whichever export wrote it (UI, API, blob storage).
_OBSERVATION_FIELDS = (
    "completionStartTime", "completion_start_time", "usageDetails", "usage_details",
    "costDetails", "cost_details", "providedModelName", "provided_model_name", "promptTokens",
    "modelParameters", "model_parameters", "parentObservationId", "parent_observation_id",
)  # fmt: skip
#: Fields of a LiteLLM logging payload, which also has ``trace_id``, ``startTime`` and
#: ``completionStartTime`` but is never a Langfuse observation.
_LITELLM_FIELDS = ("call_type", "custom_llm_provider", "model_group", "response_cost")


def _kind(item: dict[str, Any]) -> str:
    return str(item.get("type") or "").upper()


def is_langfuse_item(item: dict[str, Any]) -> bool:
    """An observation (any export spelling, ``type`` in any case or left out), or a trace that
    carries its observations.
    """
    if any(field in item for field in _LITELLM_FIELDS):
        return False
    trace_id = _get(item, "traceId", "trace_id")
    if trace_id and _kind(item) in _TYPES:
        return True
    if trace_id and _get(item, "startTime", "start_time") is not None:
        return any(field in item for field in _OBSERVATION_FIELDS)
    observations = item.get("observations")
    return isinstance(observations, list) and ("htmlPath" in item or "timestamp" in item)


def attach_traces(items: Iterator[Located]) -> Iterator[Located]:
    """Expand traces into their observations and give each observation its trace's context."""
    traces: dict[str, dict[str, Any]] = {}
    for location, item in items:
        if not isinstance(item, dict) or item.get("type") in _TYPES:
            if isinstance(item, dict):
                trace = traces.get(str(_get(item, "traceId", "trace_id")))
                item = {**item, _TRACE: trace} if trace else item
            yield location, item
            continue
        trace = {key: item.get(key) for key in ("name", "tags", "userId", "sessionId", "metadata")}
        if item.get("id"):
            traces[str(item["id"])] = trace
        observations = [o for o in item.get("observations") or [] if isinstance(o, dict)]
        for observation in observations:
            yield location, {**observation, _TRACE: trace}
        if not observations:
            yield location, item


def _input(value: Any) -> tuple[list[Message] | None, Any]:
    tools = None
    if isinstance(value, dict):
        tools = value.get("tools")
        value = value.get("messages")
    if isinstance(value, str):
        return [{"role": "user", "content": value}], tools
    if isinstance(value, list) and all(isinstance(m, dict) and "role" in m for m in value):
        return normalise_messages(value), tools
    return None, tools


def _output(value: Any) -> tuple[str | None, list[dict[str, Any]] | None]:
    if isinstance(value, str):
        return value, None
    if isinstance(value, list):
        value = next((m for m in reversed(value) if as_object(m).get("role") == "assistant"), {})
    if not isinstance(value, dict) or not value:
        return None, None
    if isinstance(value.get("choices"), list) and value["choices"]:
        value = as_object(as_object(value["choices"][0]).get("message"))
    content = value.get("content", value.get("text"))
    return (
        None if content is None else text_of(content),
        normalise_tool_calls(value.get("tool_calls")),
    )


def _usage(item: dict[str, Any]) -> tuple[int, int, int, int]:
    """``(input including cache, output, cache reads, reasoning)``."""
    details = as_object(_get(item, "usageDetails", "usage_details")) or as_object(item.get("usage"))
    plain_in = as_int(details.get("input") or _get(item, "promptTokens", "prompt_tokens"))
    plain_out = as_int(details.get("output") or _get(item, "completionTokens", "completion_tokens"))
    extra_in = sum(
        as_int(v) for k, v in details.items() if k.startswith(("input_", "cache_")) and k != "input"
    )
    extra_out = sum(as_int(v) for k, v in details.items() if k.startswith("output_"))
    cached = sum(
        as_int(v) for k, v in details.items() if "cache_read" in k or k == "input_cached_tokens"
    )
    reasoning = sum(as_int(v) for k, v in details.items() if "reasoning" in k)
    total = as_int(details.get("total"))
    if total and total == plain_in + plain_out:
        return plain_in, plain_out, cached, reasoning
    return plain_in + extra_in, plain_out + extra_out, cached, reasoning


def _time(value: Any) -> datetime | None:
    return None if value in (None, "") else to_datetime(value)


def _ms(start: datetime | None, end: datetime | None) -> float | None:
    if start is None or end is None:
        return None
    return max((end - start).total_seconds() * 1000, 0.0)


def parse_langfuse_observation(item: Any) -> RequestRecord | None:
    """One generation as a record; ``None`` for spans, events and other observations."""
    if not isinstance(item, dict):
        raise RecordError("each observation must be an object")
    # An export of generations alone may leave out ``type``; then a model makes it one.
    kind = _kind(item) or ("GENERATION" if item.get("model") else "")
    if kind != "GENERATION":
        return None
    model = item.get("model") or as_object(_get(item, "modelParameters", "model_parameters")).get(
        "model"
    )
    if not model:
        raise RecordError("'model' is required on a GENERATION observation")
    start = _time(_get(item, "startTime", "start_time"))
    if start is None:
        raise RecordError("'startTime' is required")
    end = _time(_get(item, "endTime", "end_time"))
    first = _time(_get(item, "completionStartTime", "completion_start_time"))
    messages, tools = _input(item.get("input"))
    content, calls = _output(item.get("output"))
    input_tokens, output_tokens, cached, reasoning = _usage(item)
    trace = as_object(item.get(_TRACE))
    metadata = as_object(item.get("metadata"))
    parameters = as_object(_get(item, "modelParameters", "model_parameters"))
    tags = {f"tag:{tag}": "1" for tag in trace.get("tags") or [] if isinstance(tag, str)}
    for key, value in (
        ("user_id", trace.get("userId")),
        ("session_id", trace.get("sessionId")),
        ("environment", item.get("environment")),
        ("prompt_name", _get(item, "promptName", "prompt_name")),
    ):
        if value:
            tags[key] = str(value)
    if item.get("statusMessage"):
        tags["status_message"] = str(item["statusMessage"])[:200]
    workload = metadata.get("workload") or trace.get("name") or item.get("name")
    record = RequestRecord(
        ts=start,
        model=str(model),
        messages=messages,
        tools=normalise_tools(tools),
        params={
            key: parameters[key]
            for key in ("temperature", "max_tokens", "top_p", "response_format")
            if key in parameters
        },
        response_content=content,
        response_tool_calls=calls,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cached_tokens=cached,
        reasoning_tokens=reasoning,
        first_token_ms=_ms(start, first),
        total_ms=_ms(start, end),
        streaming=first is not None,
        status="error" if item.get("level") == "ERROR" else "ok",
        external_id=str(item["id"]) if item.get("id") else None,
        trace_id=str(_get(item, "traceId", "trace_id") or "") or None,
        workload=str(workload) if workload else None,
        tags=tags,
        metadata_only=not messages or (content is None and not calls),
    )
    modality.classify(record)
    return record


register(
    Importer(
        name="langfuse",
        description="Langfuse observations and traces, exported as JSON or from the API (beta)",
        sniff=is_langfuse_item,
        parse_item=parse_langfuse_observation,
        combine=attach_traces,
        beta=True,
    )
)
