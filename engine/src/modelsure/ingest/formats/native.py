"""The ModelSure native format, sent by the SDKs to ``POST /ingest/v1/requests``.

``{"requests": [{id?, ts, workload?, tags{}, model, provider?, messages[], tools?[],
response{content, tool_calls?}, usage{input_tokens, output_tokens, cached_tokens?},
latency{first_token_ms?, total_ms}, streaming?, metadata_only?, fingerprint?, edge_sampled?}]}``

``usage.input_tokens`` already includes ``cached_tokens``. Timestamps are ISO 8601 ending in ``Z``
or an offset. A metadata-only record's ``response`` is ``{}`` or ``{"tool_calls": [{"name"}]}``.
Tags such as ``modelsure.body`` and ``modelsure.stream`` are kept like any other tag.

The SDKs add two fields. ``fingerprint`` (16 hex digits) is the workload fingerprint computed at
the edge from the system prompt and tool names, so metadata-only calls group with their workload.
``edge_sampled: true`` says the SDK already chose which bodies to send, so the server does not
sample them a second time.
"""

from __future__ import annotations

from typing import Any

from modelsure import own_calls
from modelsure.ingest.record import (
    RecordError,
    RequestRecord,
    as_float,
    as_int,
    normalise_messages,
    normalise_tool_calls,
    normalise_tools,
    text_of,
    to_datetime,
)


def parse_native_item(item: Any) -> RequestRecord:
    """Turn one native request object into a record, or raise :class:`RecordError`."""
    if not isinstance(item, dict):
        raise RecordError("each request must be an object")
    model = item.get("model")
    if not model:
        raise RecordError("'model' is required")
    response = item.get("response") or {}
    if not isinstance(response, dict):
        response = {"content": text_of(response)}
    usage = item.get("usage") or {}
    latency = item.get("latency") or {}
    tags = item.get("tags") or {}
    if not isinstance(tags, dict):
        raise RecordError("'tags' must be an object")
    metadata_only = bool(item.get("metadata_only"))
    content = response.get("content")
    return RequestRecord(
        ts=to_datetime(item.get("ts")),
        model=str(model),
        provider=item.get("provider"),
        messages=None if metadata_only else normalise_messages(item.get("messages")),
        tools=normalise_tools(item.get("tools")),
        params=dict(item.get("params") or {}),
        response_content=None if metadata_only or content is None else text_of(content),
        # Metadata-only records may still name the tools called ({"name"} only); keep the names.
        response_tool_calls=normalise_tool_calls(response.get("tool_calls")),
        input_tokens=as_int(usage.get("input_tokens")),
        output_tokens=as_int(usage.get("output_tokens")),
        cached_tokens=as_int(usage.get("cached_tokens")),
        reasoning_tokens=as_int(usage.get("reasoning_tokens")),
        first_token_ms=as_float(latency.get("first_token_ms")),
        total_ms=as_float(latency.get("total_ms")),
        streaming=bool(item.get("streaming")),
        status=str(item.get("status") or "ok"),
        external_id=str(item["id"]) if item.get("id") else None,
        trace_id=item.get("trace_id"),
        workload=item.get("workload") or None,
        tags={str(k): str(v) for k, v in tags.items()},
        metadata_only=metadata_only,
        fingerprint=str(item["fingerprint"]).lower() if item.get("fingerprint") else None,
        edge_sampled=bool(item.get("edge_sampled")),
        own_call=own_calls.is_own(item),
    )


def parse_native(payload: Any) -> tuple[list[RequestRecord], list[str]]:
    """Parse a ``{"requests": [...]}`` body. Returns records and one problem per rejected item."""
    if isinstance(payload, dict):
        items = payload.get("requests")
    elif isinstance(payload, list):
        items = payload
    else:
        items = None
    if not isinstance(items, list):
        raise RecordError('expected {"requests": [...]}')
    records: list[RequestRecord] = []
    problems: list[str] = []
    for index, item in enumerate(items):
        try:
            records.append(parse_native_item(item))
        except RecordError as error:
            problems.append(f"requests[{index}]: {error}")
    return records, problems
