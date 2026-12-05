"""A fake OpenAI-compatible endpoint with several "models" whose behaviour tests control.

Every model answers from one deterministic reference (:func:`reference_answer`), so traffic
recorded from ``fake-base`` can be replayed against ``fake-same`` and come back identical, while
the other behaviours drift from it in known ways:

* ``identical()``: the reference answer, every time.
* ``slightly_worse(share)``: for about ``share`` of requests, drops a JSON field, calls the wrong
  tool or gives a vague reply.
* ``broken_json()``: the reference with its closing brace cut off.
* ``slow(seconds)``: the reference, after a delay (streams the delay before the first token).
* ``rate_limited(times)``: answers 429 with ``Retry-After: 0`` the first ``times`` calls.
* ``judge()``: reads the two answers in a ModelSure judge prompt and prefers the one that is
  valid JSON with more fields, or that is not a vague reply; otherwise TIE.

It speaks ``POST /v1/chat/completions``, plain and streamed (with ``stream_options`` usage),
and counts tokens as whitespace-separated words.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

CATEGORIES = ("billing", "bug", "account", "shipping")
PRIORITIES = ("low", "normal", "high")
VAGUE = "Sorry, I am not sure about that."


@dataclass
class Reply:
    content: str | None = None
    tool_calls: list[dict[str, Any]] | None = None
    status: int = 200
    headers: dict[str, str] = field(default_factory=dict)
    delay_s: float = 0.0


Behaviour = Callable[[dict[str, Any], int], Reply]


def _digest(text: str) -> int:
    return int(hashlib.sha256(text.encode()).hexdigest()[:8], 16)


def _last_user(messages: list[dict[str, Any]]) -> str:
    for message in reversed(messages):
        if message.get("role") == "user":
            return str(message.get("content") or "")
    return ""


def _system(messages: list[dict[str, Any]]) -> str:
    return " ".join(str(m.get("content") or "") for m in messages if m.get("role") == "system")


def reference_answer(body: dict[str, Any]) -> Reply:
    """The deterministic "correct" answer for a chat request."""
    messages = body.get("messages") or []
    user = _last_user(messages)
    h = _digest(user)
    tools = body.get("tools") or []
    if tools:
        function = tools[0]["function"]
        keys = sorted((function.get("parameters") or {}).get("properties", {}) or {"query": {}})
        words = re.findall(r"\w+", user) or ["x"]
        arguments = {k: words[i % len(words)] for i, k in enumerate(keys)}
        return Reply(
            tool_calls=[
                {
                    "id": f"call_{h % 10_000}",
                    "name": function["name"],
                    "arguments": json.dumps(arguments),
                }
            ]
        )
    if "json" in _system(messages).lower():
        return Reply(
            content=json.dumps(
                {
                    "category": CATEGORIES[h % len(CATEGORIES)],
                    "priority": PRIORITIES[(h // 7) % len(PRIORITIES)],
                    "summary": " ".join(user.split()[:6]),
                }
            )
        )
    return Reply(
        content=f"Thanks for asking about {' '.join(user.split()[:5])}. Here is what to do next."
    )


def identical() -> Behaviour:
    return lambda body, _: reference_answer(body)


def slightly_worse(share: float = 0.4) -> Behaviour:
    def respond(body: dict[str, Any], _: int) -> Reply:
        reply = reference_answer(body)
        if _digest("worse:" + _last_user(body.get("messages") or [])) % 1000 >= share * 1000:
            return reply
        if reply.tool_calls:
            call = dict(reply.tool_calls[0])
            call["name"] = call["name"] + "_v2"
            return Reply(tool_calls=[call])
        if reply.content and reply.content.startswith("{"):
            data = json.loads(reply.content)
            data.pop("priority")
            return Reply(content=json.dumps(data))
        return Reply(content=VAGUE)

    return respond


def broken_json() -> Behaviour:
    def respond(body: dict[str, Any], _: int) -> Reply:
        reply = reference_answer(body)
        if reply.content and reply.content.endswith("}"):
            return Reply(content=reply.content[:-1])
        return reply

    return respond


def slow(seconds: float) -> Behaviour:
    def respond(body: dict[str, Any], _: int) -> Reply:
        reply = reference_answer(body)
        reply.delay_s = seconds
        return reply

    return respond


def rate_limited(times: int) -> Behaviour:
    def respond(body: dict[str, Any], call: int) -> Reply:
        if call <= times:
            return Reply(status=429, headers={"Retry-After": "0"})
        return reference_answer(body)

    return respond


def _answer_quality(text: str) -> tuple[int, int]:
    try:
        data = json.loads(text)
    except ValueError:
        data = None
    if isinstance(data, dict):
        return (2, len(data))
    if VAGUE in text or "_v2" in text:
        return (0, 0)
    return (1, 0)


def judge() -> Behaviour:
    def respond(body: dict[str, Any], _: int) -> Reply:
        prompt = _last_user(body.get("messages") or [])
        a = re.search(r"<<<ANSWER A>>>\n(.*?)\n<<<END A>>>", prompt, re.S)
        b = re.search(r"<<<ANSWER B>>>\n(.*?)\n<<<END B>>>", prompt, re.S)
        if not a or not b:
            return Reply(content="TIE")
        qa, qb = _answer_quality(a.group(1)), _answer_quality(b.group(1))
        return Reply(content="A" if qa > qb else "B" if qb > qa else "TIE")

    return respond


def _words(text: str) -> int:
    return len(text.split())


@dataclass
class FakeOpenAI:
    """A running fake endpoint. ``base_url`` ends in ``/v1``; ``calls`` counts calls per model."""

    behaviours: dict[str, Behaviour]
    server: ThreadingHTTPServer | None = None
    calls: dict[str, int] = field(default_factory=dict)
    requests: list[dict[str, Any]] = field(default_factory=list)
    #: The headers of each request in ``requests``, lower-cased.
    headers: list[dict[str, str]] = field(default_factory=list)
    _lock: threading.Lock = field(default_factory=threading.Lock)

    @property
    def base_url(self) -> str:
        assert self.server is not None
        return f"http://127.0.0.1:{self.server.server_address[1]}/v1"

    def start(self) -> FakeOpenAI:
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length) or b"{}")
                fake.handle(self, body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def stop(self) -> None:
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()

    def reset(self) -> None:
        with self._lock:
            self.calls.clear()
            self.requests.clear()
            self.headers.clear()

    def handle(self, handler: BaseHTTPRequestHandler, body: dict[str, Any]) -> None:
        model = str(body.get("model"))
        with self._lock:
            self.calls[model] = self.calls.get(model, 0) + 1
            call = self.calls[model]
            self.requests.append(body)
            self.headers.append({k.lower(): v for k, v in handler.headers.items()})
        behaviour = self.behaviours.get(model)
        if behaviour is None:
            self._json(handler, 404, {"error": {"message": f"The model '{model}' does not exist"}})
            return
        reply = behaviour(body, call)
        if reply.status != 200:
            self._json(handler, reply.status, {"error": {"message": "slow down"}}, reply.headers)
            return
        prompt_tokens = sum(_words(str(m.get("content") or "")) for m in body.get("messages") or [])
        output_text = (reply.content or "") + "".join(
            c["arguments"] for c in reply.tool_calls or []
        )
        usage = {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": max(1, _words(output_text)),
            "total_tokens": prompt_tokens + max(1, _words(output_text)),
        }
        if body.get("stream"):
            self._stream(handler, model, reply, usage)
            return
        time.sleep(reply.delay_s)
        message: dict[str, Any] = {"role": "assistant", "content": reply.content}
        if reply.tool_calls:
            message["tool_calls"] = [
                {
                    "id": c["id"],
                    "type": "function",
                    "function": {"name": c["name"], "arguments": c["arguments"]},
                }
                for c in reply.tool_calls
            ]
        self._json(
            handler,
            200,
            {
                "id": "chatcmpl-fake",
                "object": "chat.completion",
                "model": model,
                "choices": [{"index": 0, "message": message, "finish_reason": "stop"}],
                "usage": usage,
            },
        )

    @staticmethod
    def _json(
        handler: BaseHTTPRequestHandler,
        status: int,
        payload: Any,
        headers: dict[str, str] | None = None,
    ) -> None:
        data = json.dumps(payload).encode()
        handler.send_response(status)
        handler.send_header("Content-Type", "application/json")
        handler.send_header("Content-Length", str(len(data)))
        for name, value in (headers or {}).items():
            handler.send_header(name, value)
        handler.end_headers()
        handler.wfile.write(data)

    @staticmethod
    def _stream(
        handler: BaseHTTPRequestHandler, model: str, reply: Reply, usage: dict[str, int]
    ) -> None:
        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream")
        handler.send_header("Connection", "close")
        handler.end_headers()

        def send(chunk: dict[str, Any] | str) -> None:
            text = chunk if isinstance(chunk, str) else json.dumps(chunk)
            handler.wfile.write(f"data: {text}\n\n".encode())
            handler.wfile.flush()

        time.sleep(reply.delay_s)
        base = {"id": "chatcmpl-fake", "object": "chat.completion.chunk", "model": model}
        if reply.tool_calls:
            for index, call in enumerate(reply.tool_calls):
                send({**base, "choices": [{"index": 0, "delta": {"tool_calls": [
                    {"index": index, "id": call["id"], "type": "function",
                     "function": {"name": call["name"], "arguments": call["arguments"]}}
                ]}}]})  # fmt: skip
        else:
            pieces = re.findall(r"\S+\s*", reply.content or "")
            for piece in pieces:
                send({**base, "choices": [{"index": 0, "delta": {"content": piece}}]})
        send({**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]})
        send({**base, "choices": [], "usage": usage})
        send("[DONE]")
        handler.close_connection = True


FAKE_PRICES: dict[str, dict[str, float]] = {
    "fake-base": {"input": 1.0, "output": 4.0},
    "fake-same": {"input": 0.5, "output": 2.0},
    "fake-worse": {"input": 0.2, "output": 0.8},
    "fake-broken": {"input": 0.2, "output": 0.8},
    "fake-slow": {"input": 0.5, "output": 2.0},
    "fake-limited": {"input": 0.5, "output": 2.0},
    "fake-judge": {"input": 1.0, "output": 1.0},
}
"""List prices for the fake models, USD per million tokens, for ``prices:`` in settings."""


DEFAULT_BEHAVIOURS: dict[str, Behaviour] = {
    "fake-base": identical(),
    "fake-same": identical(),
    "fake-worse": slightly_worse(0.4),
    "fake-broken": broken_json(),
    "fake-slow": slow(0.05),
    "fake-limited": rate_limited(2),
    "fake-judge": judge(),
}
"""The models every test server offers. ``fake-judge`` is the AI judge."""


def start_fake_openai(behaviours: dict[str, Behaviour] | None = None) -> FakeOpenAI:
    """Start a fake endpoint on a free local port. Call ``stop()`` when done."""
    return FakeOpenAI(dict(behaviours or DEFAULT_BEHAVIOURS)).start()
