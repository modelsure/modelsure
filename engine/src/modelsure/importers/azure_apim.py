"""Azure API Management language model logs: rows of the ``ApiManagementGatewayLlmLog`` table.

Rows come from Log Analytics, exported as JSON, JSON Lines or CSV, with the table's columns:
``TimeGenerated``, ``CorrelationId``, ``RequestId``, ``DeploymentName``, ``ModelName``,
``OperationName``, ``ApiVersion``, ``Region``, ``PromptTokens``, ``CompletionTokens``,
``TotalTokens``, ``IsStreamCompletion``, ``SequenceNumber``, ``RequestMessages`` and
``ResponseMessages``. Prompts and completions are there only when "Log LLM messages" is enabled
on the API.

Azure writes one exchange as several rows sharing a ``CorrelationId``: messages over 32 KB are
split into chunks numbered by ``SequenceNumber``. Rows are joined by ``CorrelationId`` in
``SequenceNumber`` order before parsing. What Microsoft does not document, and is therefore
assumed: a chunk that is a whole JSON list of messages is appended to the others, and chunks that
are not are pieces of one JSON text and are concatenated before decoding. Rows of one exchange are
written together, so a group is complete once a few thousand later exchanges have been read.

The model is ``ModelName``, else the deployment name; the deployment is kept as the
``azure_deployment`` tag. The table names no workload, so workloads are grouped by prompt unless
an exported ``Workload`` column (added in the query) names one. Latency is read from
``TotalTime`` (milliseconds) when the export joins it from ``ApiManagementGatewayLogs``.
"""

from __future__ import annotations

import json
from collections import OrderedDict
from collections.abc import Iterator
from typing import Any

from modelsure.importers.registry import Importer, Located, register
from modelsure.ingest import modality
from modelsure.ingest.record import (
    Message,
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

_MESSAGE_COLUMNS = ("RequestMessages", "ResponseMessages")
_TOKEN_COLUMNS = ("PromptTokens", "CompletionTokens", "TotalTokens")
#: Exchanges held open while their rows arrive; older ones are complete and parsed.
_OPEN_EXCHANGES = 5000


def is_apim_llm_row(item: dict[str, Any]) -> bool:
    if item.get("Type") == "ApiManagementGatewayLlmLog":
        return True
    return "CorrelationId" in item and any(
        column in item for column in ("PromptTokens", "RequestMessages", "DeploymentName")
    )


def _join(chunks: list[Any]) -> Any:
    """One message column from its chunks, in order (see the module docstring)."""
    present = [chunk for chunk in chunks if chunk not in (None, "", [])]
    if not present:
        return None
    decoded = [_decoded(chunk) for chunk in present]
    if all(isinstance(value, list) for value in decoded):
        return [message for value in decoded for message in value]
    if len(decoded) == 1 and not isinstance(decoded[0], str):
        return decoded[0]
    text = "".join(chunk if isinstance(chunk, str) else json.dumps(chunk) for chunk in present)
    joined = _decoded(text)
    if isinstance(joined, str):
        raise RecordError("'RequestMessages' or 'ResponseMessages' is not valid JSON once joined")
    return joined


def _decoded(value: Any) -> Any:
    if isinstance(value, str) and value.lstrip()[:1] in ("[", "{"):
        try:
            return json.loads(value)
        except ValueError:
            return value
    return value


def _merge(rows: list[dict[str, Any]]) -> dict[str, Any]:
    rows = sorted(rows, key=lambda row: as_int(row.get("SequenceNumber")))
    merged: dict[str, Any] = {}
    for row in rows:
        merged.update({k: v for k, v in row.items() if v not in (None, "")})
    for column in _TOKEN_COLUMNS:
        merged[column] = max(as_int(row.get(column)) for row in rows)
    for column in _MESSAGE_COLUMNS:
        try:
            merged[column] = _join([row.get(column) for row in rows])
        except RecordError as error:
            return {"CorrelationId": merged.get("CorrelationId"), "problem": str(error)}
    merged["TimeGenerated"] = min(
        (row["TimeGenerated"] for row in rows if row.get("TimeGenerated")), default=None
    )
    return merged


def join_rows(items: Iterator[Located]) -> Iterator[Located]:
    """Join the rows of each exchange (same ``CorrelationId``) into one item."""
    open_groups: OrderedDict[str, tuple[str, list[dict[str, Any]]]] = OrderedDict()

    def finished(key: str) -> Located:
        location, rows = open_groups.pop(key)
        merged = _merge(rows)
        if "problem" in merged:
            return location, RecordError(str(merged["problem"]))
        return location, merged

    for location, item in items:
        if not isinstance(item, dict) or not item.get("CorrelationId"):
            yield location, item
            continue
        key = str(item["CorrelationId"])
        if key in open_groups:
            open_groups[key][1].append(item)
            open_groups.move_to_end(key)
        else:
            open_groups[key] = (location, [item])
        if len(open_groups) > _OPEN_EXCHANGES:
            yield finished(next(iter(open_groups)))
    while open_groups:
        yield finished(next(iter(open_groups)))


def _request(value: Any) -> tuple[list[Message] | None, dict[str, Any]]:
    """Messages and the rest of the request, whether the column holds messages or a body."""
    if isinstance(value, dict):
        return normalise_messages(value.get("messages")), value
    if isinstance(value, list):
        return normalise_messages(value), {}
    if isinstance(value, str) and value:
        return [{"role": "user", "content": value}], {}
    return None, {}


def _response(value: Any) -> tuple[str | None, list[dict[str, Any]] | None]:
    """The answer, from a chat completion body, a list of choices, or a list of messages."""
    if isinstance(value, dict):
        value = value.get("choices") or [value]
    if isinstance(value, str):
        return value, None
    if not isinstance(value, list) or not value:
        return None, None
    first = as_object(value[0])
    message = as_object(first.get("message") or first.get("delta"), first)
    content = message.get("content")
    if content is None and "text" in first:
        content = first["text"]
    return (
        None if content is None else text_of(content),
        normalise_tool_calls(message.get("tool_calls")),
    )


def _true(value: Any) -> bool:
    return value is True or str(value).strip().lower() == "true"


def parse_apim_exchange(item: Any) -> RequestRecord | None:
    """One exchange (rows already joined by :func:`join_rows`) as a record."""
    if not isinstance(item, dict):
        raise RecordError("each row must be an object")
    model = item.get("ModelName") or item.get("DeploymentName")
    if not model:
        raise RecordError("'ModelName' or 'DeploymentName' is required")
    messages, body = _request(item.get("RequestMessages"))
    content, calls = _response(item.get("ResponseMessages"))
    tags: dict[str, str] = {}
    for tag, column in (
        ("azure_deployment", "DeploymentName"),
        ("azure_operation", "OperationName"),
        ("azure_api_version", "ApiVersion"),
        ("azure_api", "ApiId"),
        ("azure_region", "Region"),
        ("request_id", "RequestId"),
    ):
        if item.get(column):
            tags[tag] = str(item[column])
    params: dict[str, Any] = {
        k: body[k] for k in ("temperature", "max_tokens", "top_p", "response_format") if k in body
    }
    record = RequestRecord(
        ts=to_datetime(item.get("TimeGenerated")),
        model=str(model),
        provider="azure",
        messages=messages,
        tools=normalise_tools(body.get("tools")),
        params=params,
        response_content=content,
        response_tool_calls=calls,
        input_tokens=as_int(item.get("PromptTokens")),
        output_tokens=as_int(item.get("CompletionTokens")),
        total_ms=as_float(item.get("TotalTime")),
        streaming=_true(item.get("IsStreamCompletion")),
        external_id=str(item.get("CorrelationId") or item.get("RequestId") or "") or None,
        workload=str(item["Workload"]) if item.get("Workload") else None,
        tags=tags,
        metadata_only=not messages or (content is None and not calls),
    )
    modality.classify(record)
    return record


register(
    Importer(
        name="azure-apim",
        description="Azure API Management ApiManagementGatewayLlmLog rows (beta)",
        sniff=is_apim_llm_row,
        parse_item=parse_apim_exchange,
        combine=join_rows,
        beta=True,
    )
)
