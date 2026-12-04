"""Read requests, responses and stream events from the OpenAI and Anthropic Python clients.

Each adapter knows one API's shapes: what the app passed in (`request`), what came back
(`finish`), and how to rebuild the answer from a stream (`stream`). They only read attributes,
never call the network, and are written against duck types so neither client is imported here.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Protocol

from .record import Call, is_omitted


@dataclass
class Request:
    """What the app asked for, in the parts the SDK needs before the answer arrives."""

    model: str
    messages: Any
    system: Any
    tools: Any
    workload: str | None
    streaming: bool


class Accumulator(Protocol):
    def feed(self, event: Any) -> bool:
        """Take one stream event. True if it carried the first piece of the answer."""

    def finish(self, call: Call) -> str | None:
        """Fill model, usage and tool calls into `call`; return the answer text."""


class Adapter(Protocol):
    provider: str

    def request(self, kwargs: Mapping[str, Any]) -> Request: ...

    def finish(self, call: Call, result: Any) -> str | None: ...

    def stream(self) -> Accumulator: ...


def _get(obj: Any, name: str, default: Any = None) -> Any:
    if obj is None:
        return default
    value = obj.get(name, default) if isinstance(obj, Mapping) else getattr(obj, name, default)
    return default if value is None or is_omitted(value) else value


def _arg(kwargs: Mapping[str, Any], name: str) -> Any:
    value = kwargs.get(name)
    return None if value is None or is_omitted(value) else value


def _workload_from_metadata(kwargs: Mapping[str, Any]) -> str | None:
    value = _get(_arg(kwargs, "metadata"), "workload")
    return value if isinstance(value, str) and value else None


def _int(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


class OpenAIChat:
    """`client.chat.completions.create`."""

    provider = "openai"

    def request(self, kwargs: Mapping[str, Any]) -> Request:
        messages = _arg(kwargs, "messages") or []
        system = next(
            (_get(m, "content") for m in messages if _get(m, "role") in ("system", "developer")),
            None,
        )
        return Request(
            model=str(_arg(kwargs, "model") or ""),
            messages=messages,
            system=system,
            tools=_arg(kwargs, "tools"),
            workload=_workload_from_metadata(kwargs),
            streaming=bool(_arg(kwargs, "stream")),
        )

    def finish(self, call: Call, result: Any) -> str | None:
        call.model = _get(result, "model", call.model)
        _openai_chat_usage(call, _get(result, "usage"))
        choices = _get(result, "choices", [])
        message = _get(choices[0], "message") if choices else None
        calls = [
            {
                "id": _get(tc, "id", ""),
                "name": _get(_get(tc, "function"), "name", ""),
                "arguments": _get(_get(tc, "function"), "arguments", ""),
            }
            for tc in _get(message, "tool_calls", [])
        ]
        call.tool_calls = calls or None
        content = _get(message, "content")
        return content if isinstance(content, str) else None

    def stream(self) -> Accumulator:
        return _OpenAIChatStream()


def _openai_chat_usage(call: Call, usage: Any) -> None:
    if usage is None:
        return
    call.input_tokens = _int(_get(usage, "prompt_tokens"))
    call.output_tokens = _int(_get(usage, "completion_tokens"))
    call.cached_tokens = _int(_get(_get(usage, "prompt_tokens_details"), "cached_tokens"))


class _OpenAIChatStream:
    def __init__(self) -> None:
        self.model: str | None = None
        self.usage: Any = None
        self.text: list[str] = []
        self.tools: dict[int, dict[str, str]] = {}

    def feed(self, event: Any) -> bool:
        self.model = _get(event, "model", self.model)
        self.usage = _get(event, "usage", self.usage)
        first = False
        for choice in _get(event, "choices", []):
            if _get(choice, "index", 0) != 0:
                continue
            delta = _get(choice, "delta")
            piece = _get(delta, "content")
            if isinstance(piece, str) and piece:
                self.text.append(piece)
                first = True
            for tc in _get(delta, "tool_calls", []):
                slot = self.tools.setdefault(
                    _get(tc, "index", 0), {"id": "", "name": "", "arguments": ""}
                )
                slot["id"] = _get(tc, "id", slot["id"])
                fn = _get(tc, "function")
                slot["name"] += _get(fn, "name", "")
                slot["arguments"] += _get(fn, "arguments", "")
                first = True
        return first

    def finish(self, call: Call) -> str | None:
        call.model = self.model or call.model
        _openai_chat_usage(call, self.usage)
        call.tool_calls = [self.tools[i] for i in sorted(self.tools)] or None
        return "".join(self.text)


class OpenAIResponses:
    """`client.responses.create`."""

    provider = "openai"

    def request(self, kwargs: Mapping[str, Any]) -> Request:
        given = _arg(kwargs, "input")
        messages: list[Any] = (
            [{"role": "user", "content": given}] if isinstance(given, str) else list(given or [])
        )
        instructions = _arg(kwargs, "instructions")
        if instructions:
            messages.insert(0, {"role": "system", "content": instructions})
        return Request(
            model=str(_arg(kwargs, "model") or ""),
            messages=messages,
            system=instructions,
            tools=_arg(kwargs, "tools"),
            workload=_workload_from_metadata(kwargs),
            streaming=bool(_arg(kwargs, "stream")),
        )

    def finish(self, call: Call, result: Any) -> str | None:
        call.model = _get(result, "model", call.model)
        usage = _get(result, "usage")
        if usage is not None:
            call.input_tokens = _int(_get(usage, "input_tokens"))
            call.output_tokens = _int(_get(usage, "output_tokens"))
            call.cached_tokens = _int(_get(_get(usage, "input_tokens_details"), "cached_tokens"))
        texts: list[str] = []
        calls: list[dict[str, Any]] = []
        for item in _get(result, "output", []):
            kind = _get(item, "type")
            if kind == "message":
                texts.extend(
                    _get(part, "text", "")
                    for part in _get(item, "content", [])
                    if _get(part, "type") == "output_text"
                )
            elif kind == "function_call":
                calls.append(
                    {
                        "id": _get(item, "call_id", ""),
                        "name": _get(item, "name", ""),
                        "arguments": _get(item, "arguments", ""),
                    }
                )
        call.tool_calls = calls or None
        return "".join(texts)

    def stream(self) -> Accumulator:
        return _OpenAIResponsesStream(self)


class _OpenAIResponsesStream:
    _FIRST = ("response.output_text.delta", "response.function_call_arguments.delta")
    _FINAL = ("response.completed", "response.incomplete", "response.failed")

    def __init__(self, adapter: OpenAIResponses) -> None:
        self.adapter = adapter
        self.final: Any = None

    def feed(self, event: Any) -> bool:
        kind = _get(event, "type")
        if kind in self._FINAL:
            self.final = _get(event, "response")
        return kind in self._FIRST

    def finish(self, call: Call) -> str | None:
        return self.adapter.finish(call, self.final) if self.final is not None else None


class AnthropicMessages:
    """`client.messages.create` and `client.messages.stream`."""

    provider = "anthropic"

    def request(self, kwargs: Mapping[str, Any]) -> Request:
        system = _arg(kwargs, "system")
        messages = list(_arg(kwargs, "messages") or [])
        if system:
            messages.insert(0, {"role": "system", "content": system})
        return Request(
            model=str(_arg(kwargs, "model") or ""),
            messages=messages,
            system=system,
            tools=_arg(kwargs, "tools"),
            workload=None,
            streaming=bool(_arg(kwargs, "stream")),
        )

    def finish(self, call: Call, result: Any) -> str | None:
        call.model = _get(result, "model", call.model)
        _anthropic_usage(call, _get(result, "usage"))
        texts: list[str] = []
        calls: list[dict[str, Any]] = []
        for block in _get(result, "content", []):
            kind = _get(block, "type")
            if kind == "text":
                texts.append(_get(block, "text", ""))
            elif kind == "tool_use":
                calls.append(
                    {
                        "id": _get(block, "id", ""),
                        "name": _get(block, "name", ""),
                        "arguments": json.dumps(
                            _plain(_get(block, "input", {})), separators=(",", ":")
                        ),
                    }
                )
        call.tool_calls = calls or None
        return "".join(texts)

    def stream(self) -> Accumulator:
        return _AnthropicStream()


def _anthropic_usage(call: Call, usage: Any) -> None:
    if usage is None:
        return
    fresh = _int(_get(usage, "input_tokens"))
    read = _int(_get(usage, "cache_read_input_tokens"))
    written = _int(_get(usage, "cache_creation_input_tokens"))
    if fresh is not None:
        call.input_tokens = fresh + (read or 0) + (written or 0)
    if read is not None:
        call.cached_tokens = read
    output = _int(_get(usage, "output_tokens"))
    if output is not None:
        call.output_tokens = output


class _AnthropicStream:
    """Rebuilds the answer from raw events. Helper events (`text`, `input_json`) are ignored."""

    def __init__(self) -> None:
        self.model: str | None = None
        self.blocks: dict[int, dict[str, Any]] = {}
        self.start_usage: Any = None
        self.output_tokens: int | None = None

    def feed(self, event: Any) -> bool:
        kind = _get(event, "type")
        if kind == "message_start":
            message = _get(event, "message")
            self.model = _get(message, "model", self.model)
            self.start_usage = _get(message, "usage")
        elif kind == "content_block_start":
            block = _get(event, "content_block")
            self.blocks[_get(event, "index", 0)] = {
                "type": _get(block, "type"),
                "id": _get(block, "id", ""),
                "name": _get(block, "name", ""),
                "text": _get(block, "text", ""),
                "json": "",
            }
        elif kind == "content_block_delta":
            slot = self.blocks.setdefault(
                _get(event, "index", 0), {"type": "text", "text": "", "json": ""}
            )
            delta = _get(event, "delta")
            slot["text"] += _get(delta, "text", "")
            slot["json"] += _get(delta, "partial_json", "")
            return True
        elif kind == "message_delta":
            self.output_tokens = _int(_get(_get(event, "usage"), "output_tokens"))
        return False

    def finish(self, call: Call) -> str | None:
        call.model = self.model or call.model
        _anthropic_usage(call, self.start_usage)
        if self.output_tokens is not None:
            call.output_tokens = self.output_tokens
        texts: list[str] = []
        calls: list[dict[str, Any]] = []
        for i in sorted(self.blocks):
            block = self.blocks[i]
            if block["type"] == "tool_use":
                calls.append(
                    {"id": block["id"], "name": block["name"], "arguments": block["json"] or "{}"}
                )
            elif block["type"] == "text":
                texts.append(block["text"])
        call.tool_calls = calls or None
        return "".join(texts)


def _plain(value: Any) -> Any:
    dump = getattr(value, "model_dump", None)
    return dump(mode="json") if callable(dump) else value
