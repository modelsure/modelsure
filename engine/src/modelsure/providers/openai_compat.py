"""One async client for every OpenAI-compatible chat endpoint.

LiteLLM proxy, OpenRouter, vLLM, SGLang, Fireworks, Together and the OpenAI API itself all speak
``POST /chat/completions``. One careful client covers them: it retries what is worth retrying,
honours ``Retry-After``, pauses every caller when the endpoint says "slow down", streams so the
time to the first token is real, and reports token usage exactly as the endpoint counted it.
"""

from __future__ import annotations

import asyncio
import json
import os
import random
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
from email.utils import parsedate_to_datetime
from typing import Any

import httpx

from modelsure import __version__, own_calls

Sleep = Callable[[float], Awaitable[None]]
_RETRY_STATUS = {408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529}
_MAX_RETRY_AFTER_S = 120.0


class ProviderError(Exception):
    """A call failed for good. ``retryable`` says whether trying later might work."""

    def __init__(self, message: str, *, status: int | None = None, retryable: bool = False) -> None:
        super().__init__(message)
        self.status = status
        self.retryable = retryable


@dataclass(frozen=True)
class Usage:
    input_tokens: int = 0
    output_tokens: int = 0
    cached_tokens: int = 0
    reasoning_tokens: int = 0


@dataclass(frozen=True)
class ChatResult:
    """One completed call. Times are milliseconds from sending the request."""

    content: str | None
    tool_calls: list[dict[str, Any]] | None
    usage: Usage
    total_ms: float
    first_token_ms: float | None = None
    finish_reason: str | None = None
    model: str | None = None
    attempts: int = 1


@dataclass
class ChatRequest:
    """What to send. ``messages`` and ``tools`` use the shapes in :mod:`modelsure.ingest.record`."""

    model: str
    messages: list[dict[str, Any]]
    tools: list[dict[str, Any]] | None = None
    temperature: float | None = None
    max_tokens: int | None = None
    stream: bool = False
    extra: dict[str, Any] = field(default_factory=dict)

    def body(self) -> dict[str, Any]:
        body: dict[str, Any] = {
            "model": self.model,
            "messages": [_wire_message(m) for m in self.messages],
            **self.extra,
        }
        if self.tools:
            body["tools"] = [
                {
                    "type": "function",
                    "function": {
                        "name": t["name"],
                        "description": t.get("description", ""),
                        "parameters": t.get("parameters") or {"type": "object"},
                    },
                }
                for t in self.tools
            ]
        if self.temperature is not None:
            body["temperature"] = self.temperature
        if self.max_tokens is not None:
            body["max_tokens"] = self.max_tokens
        if self.stream:
            body["stream"] = True
            body["stream_options"] = {"include_usage": True}
        return body


def _wire_message(message: dict[str, Any]) -> dict[str, Any]:
    wire: dict[str, Any] = {"role": message["role"], "content": message.get("content") or ""}
    if message.get("tool_calls"):
        wire["tool_calls"] = [
            {
                "id": call.get("id") or f"call_{index}",
                "type": "function",
                "function": {"name": call["name"], "arguments": call.get("arguments") or "{}"},
            }
            for index, call in enumerate(message["tool_calls"])
        ]
        if not message.get("content"):
            wire["content"] = None
    if message.get("tool_call_id"):
        wire["tool_call_id"] = message["tool_call_id"]
    return wire


def _usage(raw: dict[str, Any] | None) -> Usage:
    raw = raw or {}
    return Usage(
        input_tokens=int(raw.get("prompt_tokens") or raw.get("input_tokens") or 0),
        output_tokens=int(raw.get("completion_tokens") or raw.get("output_tokens") or 0),
        cached_tokens=int((raw.get("prompt_tokens_details") or {}).get("cached_tokens") or 0),
        reasoning_tokens=int(
            (raw.get("completion_tokens_details") or {}).get("reasoning_tokens") or 0
        ),
    )


def _tool_calls(raw: Any) -> list[dict[str, Any]] | None:
    if not raw:
        return None
    calls = [
        {
            "id": call.get("id"),
            "name": (call.get("function") or {}).get("name", ""),
            "arguments": (call.get("function") or {}).get("arguments") or "{}",
        }
        for call in raw
    ]
    return calls or None


def retry_after_seconds(headers: httpx.Headers) -> float | None:
    """Read ``Retry-After`` (seconds or an HTTP date) or ``x-ratelimit-reset-*`` hints."""
    value = headers.get("retry-after")
    if value:
        try:
            return min(max(float(value), 0.0), _MAX_RETRY_AFTER_S)
        except ValueError:
            try:
                when = parsedate_to_datetime(value).timestamp()
            except (TypeError, ValueError):
                return None
            return min(max(when - time.time(), 0.0), _MAX_RETRY_AFTER_S)
    for name in ("x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"):
        hint = headers.get(name)
        if hint and hint.endswith("s") and hint[:-1].replace(".", "", 1).isdigit():
            return min(float(hint[:-1]), _MAX_RETRY_AFTER_S)
    return None


class RateLimit:
    """At most ``rpm`` requests and ``tpm`` tokens in any one minute, for one endpoint.

    Tokens are estimated before the call (about four characters a token, plus the answer's
    ``max_tokens``), which is what providers count against a limit too. A single request larger
    than ``tpm`` still goes, alone, rather than waiting forever.
    """

    WINDOW_S = 60.0

    def __init__(
        self,
        rpm: int | None,
        tpm: int | None,
        *,
        clock: Callable[[], float] = time.monotonic,
        sleep: Sleep = asyncio.sleep,
    ) -> None:
        self.rpm, self.tpm = rpm, tpm
        self._clock, self._sleep = clock, sleep
        self._sent: list[tuple[float, int]] = []

    async def acquire(self, tokens: int) -> None:
        while True:
            now = self._clock()
            self._sent = [(at, n) for at, n in self._sent if now - at < self.WINDOW_S]
            used = sum(n for _, n in self._sent)
            fits_requests = self.rpm is None or len(self._sent) < self.rpm
            fits_tokens = self.tpm is None or not self._sent or used + tokens <= self.tpm
            if fits_requests and fits_tokens:
                self._sent.append((now, tokens))
                return
            await self._sleep(max(self.WINDOW_S - (now - self._sent[0][0]), 0.01))


def estimate_tokens(request: ChatRequest) -> int:
    """A rough count of the tokens a request uses, for rate limits only."""
    return len(json.dumps(request.body(), ensure_ascii=False)) // 4 + (request.max_tokens or 0)


class OpenAICompatClient:
    """Async client for ``{base_url}/chat/completions``. Share one per endpoint.

    ``max_concurrency`` bounds calls in flight. When any call is told to back off (429 with
    ``Retry-After``), every caller waits until that moment, so the endpoint sees one pause
    instead of a stampede of retries.
    """

    def __init__(
        self,
        base_url: str,
        api_key: str | None = None,
        *,
        timeout_s: float = 120.0,
        max_retries: int = 5,
        max_concurrency: int = 8,
        backoff_base_s: float = 0.5,
        backoff_cap_s: float = 20.0,
        sleep: Sleep = asyncio.sleep,
        transport: httpx.AsyncBaseTransport | None = None,
        rpm: int | None = None,
        tpm: int | None = None,
        gateway: bool = False,
    ) -> None:
        # Every call is marked as ModelSure's own, so a gateway's log of it is dropped when it
        # comes back as traffic (see modelsure.own_calls).
        headers = {"user-agent": f"modelsure/{__version__}", **own_calls.headers()}
        self.gateway = gateway
        if api_key:
            headers["authorization"] = f"Bearer {api_key}"
        self.base_url = base_url.rstrip("/")
        self.max_retries = max_retries
        self._backoff_base_s = backoff_base_s
        self._backoff_cap_s = backoff_cap_s
        self._sleep = sleep
        self._gate = asyncio.Semaphore(max_concurrency)
        self._limit = RateLimit(rpm, tpm, sleep=sleep) if rpm or tpm else None
        self._paused_until = 0.0
        self._http = httpx.AsyncClient(
            base_url=self.base_url,
            headers=headers,
            timeout=httpx.Timeout(timeout_s, connect=min(timeout_s, 10.0)),
            transport=transport,
        )

    @classmethod
    def from_env(cls, base_url: str, api_key_env: str | None, **kwargs: Any) -> OpenAICompatClient:
        """Build a client whose key is read from the named environment variable."""
        api_key = os.environ.get(api_key_env) if api_key_env else None
        return cls(base_url, api_key, **kwargs)

    async def aclose(self) -> None:
        await self._http.aclose()

    async def __aenter__(self) -> OpenAICompatClient:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.aclose()

    async def chat(self, request: ChatRequest) -> ChatResult:
        """Send one chat completion, retrying transient failures. Raises :class:`ProviderError`."""
        attempt = 0
        while True:
            attempt += 1
            await self._wait_for_pause()
            if self._limit is not None:
                await self._limit.acquire(estimate_tokens(request))
            try:
                async with self._gate:
                    result = await (
                        self._stream(request) if request.stream else self._once(request)
                    )
                return replace(result, attempts=attempt)
            except _Retry as retry:
                if attempt > self.max_retries:
                    raise ProviderError(
                        f"{request.model} at {self.base_url}: gave up after {attempt} attempts "
                        f"({retry.reason}).",
                        status=retry.status,
                        retryable=True,
                    ) from None
                delay = retry.after if retry.after is not None else self._backoff(attempt)
                if retry.status == 429:
                    self._paused_until = max(self._paused_until, time.monotonic() + delay)
                await self._sleep(delay)

    def _body(self, request: ChatRequest) -> dict[str, Any]:
        """The request body with ModelSure's own-call marks added."""
        body = request.body()
        for key, value in own_calls.body_fields(gateway=self.gateway).items():
            if key == "metadata" and isinstance(body.get("metadata"), dict):
                value = {**body["metadata"], **value}
            body[key] = value
        return body

    def _backoff(self, attempt: int) -> float:
        """Exponential backoff with full jitter."""
        ceiling = min(self._backoff_cap_s, self._backoff_base_s * 2 ** (attempt - 1))
        return random.uniform(0, ceiling)

    async def _wait_for_pause(self) -> None:
        remaining = self._paused_until - time.monotonic()
        if remaining > 0:
            await self._sleep(remaining)

    def _check(self, response: httpx.Response, body: str) -> None:
        if response.status_code < 400:
            return
        message = _error_message(body) or response.reason_phrase
        if response.status_code in _RETRY_STATUS:
            raise _Retry(
                f"HTTP {response.status_code}: {message}",
                status=response.status_code,
                after=retry_after_seconds(response.headers),
            )
        hint = {
            401: " Check the API key for this endpoint.",
            403: " The key is not allowed to use this model.",
            404: " Check the model name and the endpoint URL.",
        }.get(response.status_code, "")
        raise ProviderError(
            f"HTTP {response.status_code} from {self.base_url}: {message}.{hint}",
            status=response.status_code,
        )

    async def _once(self, request: ChatRequest) -> ChatResult:
        started = time.perf_counter()
        try:
            response = await self._http.post("/chat/completions", json=self._body(request))
        except (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError) as error:
            raise _Retry(_network_reason(error)) from error
        self._check(response, response.text)
        total_ms = (time.perf_counter() - started) * 1000
        try:
            payload = response.json()
            choice = (payload.get("choices") or [{}])[0]
        except (ValueError, AttributeError) as error:
            raise ProviderError(f"{self.base_url} returned a response that is not JSON.") from error
        message = choice.get("message") or {}
        return ChatResult(
            content=message.get("content"),
            tool_calls=_tool_calls(message.get("tool_calls")),
            usage=_usage(payload.get("usage")),
            total_ms=total_ms,
            finish_reason=choice.get("finish_reason"),
            model=payload.get("model"),
        )

    async def _stream(self, request: ChatRequest) -> ChatResult:
        started = time.perf_counter()
        first_token_ms: float | None = None
        content: list[str] = []
        calls: dict[int, dict[str, Any]] = {}
        usage: dict[str, Any] | None = None
        finish_reason: str | None = None
        model: str | None = None
        try:
            async with self._http.stream(
                "POST", "/chat/completions", json=self._body(request)
            ) as response:
                if response.status_code >= 400:
                    self._check(response, (await response.aread()).decode("utf-8", "replace"))
                async for line in response.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    try:
                        chunk = json.loads(data)
                    except ValueError:
                        continue
                    model = chunk.get("model") or model
                    usage = chunk.get("usage") or usage
                    for choice in chunk.get("choices") or []:
                        delta = choice.get("delta") or {}
                        piece = delta.get("content")
                        if first_token_ms is None and (piece or delta.get("tool_calls")):
                            first_token_ms = (time.perf_counter() - started) * 1000
                        if piece:
                            content.append(piece)
                        for call in delta.get("tool_calls") or []:
                            slot = calls.setdefault(
                                int(call.get("index", 0)), {"name": "", "arguments": ""}
                            )
                            slot["id"] = call.get("id") or slot.get("id")
                            function = call.get("function") or {}
                            slot["name"] += function.get("name") or ""
                            slot["arguments"] += function.get("arguments") or ""
                        finish_reason = choice.get("finish_reason") or finish_reason
        except (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError) as error:
            raise _Retry(_network_reason(error)) from error
        return ChatResult(
            content="".join(content) if content or not calls else None,
            tool_calls=[
                {"id": c.get("id"), "name": c["name"], "arguments": c["arguments"] or "{}"}
                for _, c in sorted(calls.items())
            ]
            or None,
            usage=_usage(usage),
            total_ms=(time.perf_counter() - started) * 1000,
            first_token_ms=first_token_ms,
            finish_reason=finish_reason,
            model=model,
        )


class _Retry(Exception):
    def __init__(
        self, reason: str, *, status: int | None = None, after: float | None = None
    ) -> None:
        super().__init__(reason)
        self.reason = reason
        self.status = status
        self.after = after


def _error_message(body: str) -> str:
    try:
        payload = json.loads(body)
    except ValueError:
        return body.strip()[:200]
    error = payload.get("error") if isinstance(payload, dict) else None
    if isinstance(error, dict):
        return str(error.get("message") or error)[:200]
    if isinstance(error, str):
        return error[:200]
    return body.strip()[:200]


def _network_reason(error: Exception) -> str:
    if isinstance(error, httpx.ConnectError):
        return "could not connect"
    if isinstance(error, httpx.TimeoutException):
        return "timed out"
    return type(error).__name__


class ClientPool:
    """One shared client per endpoint and key, so concurrency limits apply per endpoint."""

    def __init__(self, **client_options: Any) -> None:
        self._options = client_options
        self._clients: dict[tuple[str, str | None], OpenAICompatClient] = {}

    def get(
        self,
        base_url: str,
        api_key_env: str | None,
        *,
        max_concurrency: int = 8,
        timeout_s: float = 120.0,
        rpm: int | None = None,
        tpm: int | None = None,
        gateway: bool = False,
    ) -> OpenAICompatClient:
        key = (base_url.rstrip("/"), api_key_env)
        client = self._clients.get(key)
        if client is None:
            options = {
                "max_concurrency": max_concurrency, "timeout_s": timeout_s, "rpm": rpm, "tpm": tpm,
                "gateway": gateway, **self._options,
            }  # fmt: skip
            client = OpenAICompatClient.from_env(base_url, api_key_env, **options)
            self._clients[key] = client
        return client

    async def aclose(self) -> None:
        for client in self._clients.values():
            await client.aclose()
        self._clients.clear()
