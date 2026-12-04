"""The one internal shape every ingest format and importer is normalised into.

Messages follow the OpenAI chat shape because every replay goes to an OpenAI-compatible
endpoint: ``{"role", "content", "tool_calls"?, "tool_call_id"?}``. Tool calls are flattened to
``{"id", "name", "arguments"}`` with ``arguments`` as a JSON string, exactly as providers return
them, so a byte-for-byte comparison means something.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

Message = dict[str, Any]
ToolCall = dict[str, Any]
ToolDef = dict[str, Any]


class RecordError(ValueError):
    """One incoming item could not be understood. The message names the field."""


@dataclass
class RequestRecord:
    """One LLM call: metadata always, the conversation only when it was sent to us."""

    ts: datetime
    model: str
    provider: str | None = None
    messages: list[Message] | None = None
    tools: list[ToolDef] | None = None
    params: dict[str, Any] = field(default_factory=dict)
    response_content: str | None = None
    response_tool_calls: list[ToolCall] | None = None
    input_tokens: int = 0
    output_tokens: int = 0
    cached_tokens: int = 0
    reasoning_tokens: int = 0
    first_token_ms: float | None = None
    total_ms: float | None = None
    streaming: bool = False
    status: str = "ok"
    external_id: str | None = None
    trace_id: str | None = None
    workload: str | None = None
    tags: dict[str, str] = field(default_factory=dict)
    metadata_only: bool = False

    @property
    def has_body(self) -> bool:
        """True when there is enough text to replay this call against another model."""
        if self.metadata_only or not self.messages:
            return False
        return self.response_content is not None or bool(self.response_tool_calls)

    @property
    def system_prompt(self) -> str:
        return "\n\n".join(
            str(m.get("content") or "") for m in self.messages or [] if m.get("role") == "system"
        )

    def body(self) -> dict[str, Any]:
        """The part of the record stored as a blob."""
        return {
            "messages": self.messages or [],
            "tools": self.tools,
            "params": self.params,
            "response": {"content": self.response_content, "tool_calls": self.response_tool_calls},
        }


def as_object(value: Any, fallback: dict[str, Any] | None = None) -> dict[str, Any]:
    """``value`` if it is a JSON object, else ``fallback`` (an empty object by default)."""
    if isinstance(value, dict):
        return value
    return {} if fallback is None else fallback


def to_datetime(value: Any) -> datetime:
    """Accept ISO 8601 strings, epoch seconds/milliseconds/nanoseconds, or datetimes."""
    if value is None or value == "":
        return datetime.now(UTC)
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=UTC)
    if isinstance(value, int | float) or (isinstance(value, str) and value.isdigit()):
        number = float(value)
        if number > 1e17:
            number /= 1e9
        elif number > 1e14:
            number /= 1e6
        elif number > 1e11:
            number /= 1e3
        return datetime.fromtimestamp(number, UTC)
    if isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError as error:
            raise RecordError(f"'{value}' is not a timestamp") from error
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)
    raise RecordError(f"'{value!r}' is not a timestamp")


def text_of(content: Any) -> str:
    """Flatten message content (a string or a list of parts) into plain text."""
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        pieces: list[str] = []
        for part in content:
            if isinstance(part, str):
                pieces.append(part)
            elif isinstance(part, dict):
                kind = part.get("type", "text")
                if kind in ("text", "input_text", "output_text"):
                    pieces.append(str(part.get("text") or part.get("content") or ""))
                else:
                    pieces.append(f"[{kind}]")
        return "".join(pieces)
    if isinstance(content, dict):
        return text_of(content.get("text") or content.get("content"))
    return str(content)


def arguments_json(arguments: Any) -> str:
    """Tool arguments as a JSON string, whether they arrived as text or as an object."""
    if arguments is None:
        return "{}"
    if isinstance(arguments, str):
        return arguments
    return json.dumps(arguments, ensure_ascii=False, separators=(",", ":"))


def normalise_tool_calls(calls: Any) -> list[ToolCall] | None:
    """Accept OpenAI (``{"function": {...}}``) or flat (``{"name", "arguments"}``) tool calls."""
    if not calls:
        return None
    normalised: list[ToolCall] = []
    for call in calls:
        if not isinstance(call, dict):
            continue
        function = as_object(call.get("function"), call)
        name = function.get("name")
        if not name:
            continue
        normalised.append(
            {
                "id": call.get("id"),
                "name": str(name),
                "arguments": arguments_json(function.get("arguments")),
            }
        )
    return normalised or None


def normalise_messages(messages: Any) -> list[Message] | None:
    """Messages in the OpenAI chat shape with text content."""
    if messages is None:
        return None
    if isinstance(messages, str):
        return [{"role": "user", "content": messages}]
    if not isinstance(messages, list):
        raise RecordError("'messages' must be a list")
    normalised: list[Message] = []
    for raw in messages:
        if not isinstance(raw, dict) or "role" not in raw:
            raise RecordError("each message needs a 'role'")
        role = str(raw["role"])
        if role == "developer":
            role = "system"
        message: Message = {"role": role, "content": text_of(raw.get("content"))}
        tool_calls = normalise_tool_calls(raw.get("tool_calls"))
        if tool_calls:
            message["tool_calls"] = tool_calls
        if raw.get("tool_call_id"):
            message["tool_call_id"] = str(raw["tool_call_id"])
        normalised.append(message)
    return normalised


def normalise_tools(tools: Any) -> list[ToolDef] | None:
    """Tool definitions as ``{"name", "description", "parameters"}``."""
    if not tools:
        return None
    normalised: list[ToolDef] = []
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        function = as_object(tool.get("function"), tool)
        name = function.get("name")
        if not name:
            continue
        normalised.append(
            {
                "name": str(name),
                "description": str(function.get("description") or ""),
                "parameters": function.get("parameters")
                or function.get("input_schema")
                or {"type": "object"},
            }
        )
    return normalised or None


def as_int(value: Any) -> int:
    try:
        return max(int(value or 0), 0)
    except (TypeError, ValueError):
        return 0


def as_float(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None
