"""One captured model call, and its shape on the wire (`POST /ingest/v1/requests`).

A `Call` is filled in on the caller's thread with cheap attribute reads only. Turning it into JSON,
scrubbing and size checks happen later on the sender thread (`to_wire`), so the request path pays
for none of it.

Token counts follow one convention whatever the provider: `input_tokens` is every input token,
including those read from the prompt cache, and `cached_tokens` is the cached part of it. OpenAI
already counts this way; Anthropic's separate cache counts are added in by the adapter.
"""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from .scrub import Scrubber, scrub_value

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
    id: str = field(default_factory=lambda: uuid.uuid4().hex)


def workload_key(explicit: str | None, system: Any, tools: Any) -> str:
    """The key the sampler counts against: the workload name, or a fingerprint of prompt and tools.

    ModelSure groups untagged calls by system prompt and tools; the sampler approximates that so the
    daily cap applies per workload even when the app names none.
    """
    if explicit:
        return explicit
    names = sorted(_tool_name(t) for t in tools or ())
    text = system if isinstance(system, str) else json.dumps(jsonable(system), sort_keys=True)
    digest = hashlib.blake2b(digest_size=8)
    digest.update(text[:8192].encode(errors="replace"))
    digest.update("\x00".join(names).encode())
    return "fp:" + digest.hexdigest()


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
) -> dict[str, Any]:
    """The request as ModelSure's native ingest format expects it."""
    out: dict[str, Any] = {
        "id": call.id,
        "ts": datetime.fromtimestamp(call.started_at, tz=UTC).isoformat(timespec="milliseconds"),
        "tags": dict(call.tags),
        "model": call.model,
    }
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
            messages = scrub_value(messages, scrubbers)
            response = scrub_value(response, scrubbers)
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
