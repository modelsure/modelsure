"""One captured model call, and its shape on the wire (`POST /ingest/v1/requests`).

A `Call` is filled in on the caller's thread with cheap attribute reads only. Turning it into JSON,
scrubbing and size checks happen later on the sender thread (`to_wire`), so the request path pays
for none of it.

Token counts follow one convention whatever the provider: `input_tokens` is every input token,
including those read from the prompt cache, and `cached_tokens` is the cached part of it. OpenAI
already counts this way; Anthropic's separate cache counts are added in by the adapter.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from modelsure.ingest.grouping import prompt_fingerprint
from modelsure.ingest.record import text_of

from .scrub import Rule, Scrubber, scrub_value

#: Tag set on a request whose body was over `max_body_bytes` and so was sent as metadata only.
TAG_BODY_TOO_LARGE = "modelsure.body"
#: Tag set on a stream the app stopped reading before it ended.
TAG_STREAM = "modelsure.stream"


@dataclass
class Call:
    """What the SDK knows about one model call. Bodies are present only if the sampler kept them."""

    model: str
    provider: str | None
    started_at: float
    total_ms: float
    first_token_ms: float | None = None
    streaming: bool = False
    input_tokens: int | None = None
    output_tokens: int | None = None
    cached_tokens: int | None = None
    workload: str | None = None
    tags: dict[str, str] = field(default_factory=dict)
    tools: list[Any] | None = None
    tool_calls: list[dict[str, Any]] | None = None
    messages: list[Any] | None = None
    content: str | None = None
    keep_body: bool = False
    fingerprint: str | None = None
    id: str = field(default_factory=lambda: uuid.uuid4().hex)


def system_text(*parts: Any) -> str:
    """The system prompt as the server reads it: each part's text, joined by a blank line.

    Parts may be strings, content-part lists or SDK objects; they flatten exactly as the server
    flattens stored messages, so the edge fingerprint and the server's agree.
    """
    return "\n\n".join(text_of(jsonable(p)) for p in parts if p is not None)


def tool_names(tools: Any) -> list[str]:
    """Names of the tools on offer, in OpenAI, Anthropic or Gemini shape."""
    names: list[str] = []
    for tool in tools or ():
        tool = jsonable(tool)
        if isinstance(tool, dict) and isinstance(tool.get("function_declarations"), list):
            names.extend(str(d.get("name", "")) for d in tool["function_declarations"])
        elif isinstance(tool, dict) and isinstance(tool.get("functionDeclarations"), list):
            names.extend(str(d.get("name", "")) for d in tool["functionDeclarations"])
        elif isinstance(tool, dict) and isinstance(tool.get("toolSpec"), dict):
            names.append(str(tool["toolSpec"].get("name", "")))
        else:
            names.append(_tool_name(tool))
    return names


def workload_fingerprint(system: str, tools: Any) -> str:
    """The workload fingerprint, computed in the app so metadata-only calls group correctly.

    Only the hash leaves the process, never the prompt.
    """
    return prompt_fingerprint(system, tool_names(tools))


def _tool_name(tool: Any) -> str:
    tool = jsonable(tool)
    if isinstance(tool, dict):
        fn = tool.get("function")
        name = fn.get("name") if isinstance(fn, dict) else tool.get("name")
        if isinstance(name, str):
            return name
    return ""


def jsonable(value: Any) -> Any:
    """A JSON-safe deep copy of SDK objects, pydantic models included. Others become text."""
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, dict):
        return {str(k): jsonable(v) for k, v in value.items() if not is_omitted(v)}
    if isinstance(value, (list, tuple)):
        return [jsonable(v) for v in value]
    dump = getattr(value, "model_dump", None)
    if callable(dump):
        try:
            return jsonable(dump(mode="json", exclude_none=True))
        except Exception:
            return str(value)
    return str(value)


def is_omitted(value: Any) -> bool:
    """True for the SDKs' "not given" sentinels (`NOT_GIVEN`, `omit`)."""
    return type(value).__name__ in {"NotGiven", "Omit"}


def to_wire(
    call: Call,
    *,
    scrub: bool,
    scrubbers: Sequence[Scrubber],
    max_body_bytes: int,
    rules: Sequence[Rule] | None = None,
) -> dict[str, Any]:
    """The request as ModelSure's native ingest format expects it."""
    out: dict[str, Any] = {
        "id": call.id,
        "ts": datetime.fromtimestamp(call.started_at, tz=UTC).isoformat(timespec="milliseconds"),
        "tags": dict(call.tags),
        "model": call.model,
        "edge_sampled": True,
    }
    if call.fingerprint:
        out["fingerprint"] = call.fingerprint
    if call.workload:
        out["workload"] = call.workload
    if call.provider:
        out["provider"] = call.provider
    if call.tools:
        out["tools"] = call.tools
    usage: dict[str, int] = {
        "input_tokens": call.input_tokens or 0,
        "output_tokens": call.output_tokens or 0,
    }
    if call.cached_tokens is not None:
        usage["cached_tokens"] = call.cached_tokens
    out["usage"] = usage
    latency: dict[str, float] = {"total_ms": round(call.total_ms, 1)}
    if call.first_token_ms is not None:
        latency["first_token_ms"] = round(call.first_token_ms, 1)
    out["latency"] = latency
    if call.streaming:
        out["streaming"] = True

    if call.keep_body:
        messages = call.messages or []
        response: dict[str, Any] = {"content": call.content or ""}
        if call.tool_calls:
            response["tool_calls"] = call.tool_calls
        if scrub:
            messages = scrub_value(messages, scrubbers, rules)
            response = scrub_value(response, scrubbers, rules)
        size = len(json.dumps([messages, response], ensure_ascii=False).encode())
        if size <= max_body_bytes:
            out["messages"] = messages
            out["response"] = response
            return out
        out["tags"][TAG_BODY_TOO_LARGE] = "over-max-body-bytes"

    out["metadata_only"] = True
    response_meta: dict[str, Any] = {}
    if call.tool_calls:
        response_meta["tool_calls"] = [{"name": tc.get("name", "")} for tc in call.tool_calls]
    out["response"] = response_meta
    return out
