"""Local servers for the SDK tests: a ModelSure ingest endpoint and a fake model provider.

Nothing here talks to the internet. The fake provider speaks just enough of the OpenAI Chat
Completions, OpenAI Responses and Anthropic Messages APIs (plain and streamed) for the real client
libraries to parse its answers.
"""

from __future__ import annotations

import gzip
import json
import threading
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest

from modelsure import sdk
from modelsure.sdk.instrument import uninstrument

from .servers import FAST, Ingest


def _serve(handler: type[BaseHTTPRequestHandler]) -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


class _Quiet(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        return None

    def _body(self) -> bytes:
        return self.rfile.read(int(self.headers.get("Content-Length", "0")))

    def _json(self, status: int, payload: Any) -> None:
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _sse(self, events: list[tuple[str | None, Any]]) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for name, data in events:
            if name:
                self.wfile.write(f"event: {name}\n".encode())
            text = data if isinstance(data, str) else json.dumps(data)
            self.wfile.write(f"data: {text}\n\n".encode())
            self.wfile.flush()


@pytest.fixture
def ingest() -> Iterator[Ingest]:
    state = Ingest(url="")

    class Handler(_Quiet):
        def do_POST(self) -> None:
            raw = self._body()
            status = state.statuses.pop(0) if state.statuses else 202
            if status == 202:
                body = (
                    gzip.decompress(raw) if self.headers.get("Content-Encoding") == "gzip" else raw
                )
                state.batches.append(json.loads(body))
                state.headers.append(dict(self.headers))
            self._json(status, {"ok": status == 202})

    server, url = _serve(Handler)
    state.url = url
    yield state
    server.shutdown()


@pytest.fixture
def provider() -> Iterator[str]:
    """A fake OpenAI and Anthropic API. Asking with `tools` gets a tool call back."""

    class Handler(_Quiet):
        def do_POST(self) -> None:
            body = json.loads(self._body() or b"{}")
            routes: dict[str, Callable[[dict[str, Any]], None]] = {
                "/v1/chat/completions": self._chat,
                "/v1/responses": self._responses,
                "/v1/messages": self._messages,
            }
            route = routes.get(self.path.split("?")[0])
            if route is None:
                self._json(404, {"error": "not found"})
            else:
                route(body)

        def _chat(self, body: dict[str, Any]) -> None:
            model = body["model"] + "-2026-01-01"
            usage = {
                "prompt_tokens": 12,
                "completion_tokens": 5,
                "total_tokens": 17,
                "prompt_tokens_details": {"cached_tokens": 4},
            }
            tool = bool(body.get("tools"))
            if not body.get("stream"):
                message: dict[str, Any] = {
                    "role": "assistant",
                    "content": None if tool else "Hello there",
                }
                if tool:
                    message["tool_calls"] = [
                        {
                            "id": "call_1",
                            "type": "function",
                            "function": {"name": "get_weather", "arguments": '{"city":"Paris"}'},
                        }
                    ]
                self._json(
                    200,
                    {
                        "id": "chatcmpl-1",
                        "object": "chat.completion",
                        "created": 1,
                        "model": model,
                        "choices": [
                            {
                                "index": 0,
                                "message": message,
                                "finish_reason": "tool_calls" if tool else "stop",
                            }
                        ],
                        "usage": usage,
                    },
                )
                return

            def chunk(delta: dict[str, Any], **extra: Any) -> dict[str, Any]:
                return {
                    "id": "chatcmpl-1",
                    "object": "chat.completion.chunk",
                    "created": 1,
                    "model": model,
                    "choices": [{"index": 0, "delta": delta, "finish_reason": None}],
                    **extra,
                }

            events: list[tuple[str | None, Any]] = [(None, chunk({"role": "assistant"}))]
            if tool:
                events += [
                    (
                        None,
                        chunk(
                            {
                                "tool_calls": [
                                    {
                                        "index": 0,
                                        "id": "call_1",
                                        "type": "function",
                                        "function": {"name": "get_weather", "arguments": ""},
                                    }
                                ]
                            }
                        ),
                    ),
                    (
                        None,
                        chunk(
                            {"tool_calls": [{"index": 0, "function": {"arguments": '{"city":'}}]}
                        ),
                    ),
                    (
                        None,
                        chunk(
                            {"tool_calls": [{"index": 0, "function": {"arguments": '"Paris"}'}}]}
                        ),
                    ),
                ]
            else:
                events += [(None, chunk({"content": "Hel"})), (None, chunk({"content": "lo"}))]
            events.append(
                (
                    None,
                    {
                        "id": "chatcmpl-1",
                        "object": "chat.completion.chunk",
                        "created": 1,
                        "model": model,
                        "choices": [],
                        "usage": usage,
                    },
                )
            )
            events.append((None, "[DONE]"))
            self._sse(events)

        def _responses(self, body: dict[str, Any]) -> None:
            response = {
                "id": "resp_1",
                "object": "response",
                "created_at": 1,
                "status": "completed",
                "model": body["model"] + "-2026-01-01",
                "parallel_tool_calls": True,
                "tool_choice": "auto",
                "tools": [],
                "output": [
                    {
                        "id": "msg_1",
                        "type": "message",
                        "role": "assistant",
                        "status": "completed",
                        "content": [{"type": "output_text", "text": "Bonjour", "annotations": []}],
                    }
                ],
                "usage": {
                    "input_tokens": 9,
                    "output_tokens": 2,
                    "total_tokens": 11,
                    "input_tokens_details": {"cached_tokens": 0},
                    "output_tokens_details": {"reasoning_tokens": 0},
                },
            }
            if not body.get("stream"):
                self._json(200, response)
                return
            self._sse(
                [
                    (
                        "response.created",
                        {
                            "type": "response.created",
                            "sequence_number": 0,
                            "response": {**response, "status": "in_progress", "output": []},
                        },
                    ),
                    (
                        "response.output_text.delta",
                        {
                            "type": "response.output_text.delta",
                            "sequence_number": 1,
                            "item_id": "msg_1",
                            "output_index": 0,
                            "content_index": 0,
                            "delta": "Bonjour",
                            "logprobs": [],
                        },
                    ),
                    (
                        "response.completed",
                        {"type": "response.completed", "sequence_number": 2, "response": response},
                    ),
                ]
            )

        def _messages(self, body: dict[str, Any]) -> None:
            model = body["model"] + "-20260101"
            tool = bool(body.get("tools"))
            usage = {
                "input_tokens": 20,
                "output_tokens": 6,
                "cache_read_input_tokens": 100,
                "cache_creation_input_tokens": 0,
            }
            content: list[dict[str, Any]] = [{"type": "text", "text": "Hi from Claude"}]
            if tool:
                content.append(
                    {
                        "type": "tool_use",
                        "id": "toolu_1",
                        "name": "get_weather",
                        "input": {"city": "Paris"},
                    }
                )
            message = {
                "id": "msg_1",
                "type": "message",
                "role": "assistant",
                "model": model,
                "content": content,
                "stop_reason": "tool_use" if tool else "end_turn",
                "stop_sequence": None,
                "usage": usage,
            }
            if not body.get("stream"):
                self._json(200, message)
                return
            events: list[tuple[str | None, Any]] = [
                (
                    "message_start",
                    {
                        "type": "message_start",
                        "message": {
                            **message,
                            "content": [],
                            "stop_reason": None,
                            "usage": {**usage, "output_tokens": 1},
                        },
                    },
                ),
                (
                    "content_block_start",
                    {
                        "type": "content_block_start",
                        "index": 0,
                        "content_block": {"type": "text", "text": ""},
                    },
                ),
                (
                    "content_block_delta",
                    {
                        "type": "content_block_delta",
                        "index": 0,
                        "delta": {"type": "text_delta", "text": "Hi from "},
                    },
                ),
                (
                    "content_block_delta",
                    {
                        "type": "content_block_delta",
                        "index": 0,
                        "delta": {"type": "text_delta", "text": "Claude"},
                    },
                ),
                ("content_block_stop", {"type": "content_block_stop", "index": 0}),
            ]
            if tool:
                events += [
                    (
                        "content_block_start",
                        {
                            "type": "content_block_start",
                            "index": 1,
                            "content_block": {
                                "type": "tool_use",
                                "id": "toolu_1",
                                "name": "get_weather",
                                "input": {},
                            },
                        },
                    ),
                    (
                        "content_block_delta",
                        {
                            "type": "content_block_delta",
                            "index": 1,
                            "delta": {"type": "input_json_delta", "partial_json": '{"city":'},
                        },
                    ),
                    (
                        "content_block_delta",
                        {
                            "type": "content_block_delta",
                            "index": 1,
                            "delta": {"type": "input_json_delta", "partial_json": '"Paris"}'},
                        },
                    ),
                    ("content_block_stop", {"type": "content_block_stop", "index": 1}),
                ]
            events += [
                (
                    "message_delta",
                    {
                        "type": "message_delta",
                        "delta": {"stop_reason": "end_turn", "stop_sequence": None},
                        "usage": {"output_tokens": 6},
                    },
                ),
                ("message_stop", {"type": "message_stop"}),
            ]
            self._sse(events)

    server, url = _serve(Handler)
    yield url
    server.shutdown()


@pytest.fixture(autouse=True)
def clean_sdk(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Each test starts with the SDK off, no patches, and no ModelSure variables set."""
    for name in ("MODELSURE_API_KEY", "MODELSURE_INGEST_KEY", "MODELSURE_ENDPOINT"):
        monkeypatch.delenv(name, raising=False)
    yield
    sdk.shutdown(timeout_s=1.0)
    uninstrument()


@pytest.fixture
def start(ingest: Ingest) -> Callable[..., sdk.Runtime]:
    """`init()` aimed at the test ingest server, sending fast and keeping every body unless told."""

    def run(**options: Any) -> sdk.Runtime:
        options.setdefault("sample", 1.0)
        options.setdefault("api_key", "ms_test_key")
        rt = sdk.init(endpoint=ingest.url, transport=FAST, **options)
        assert rt is not None
        return rt

    return run
