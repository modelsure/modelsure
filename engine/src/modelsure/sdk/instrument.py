"""Capture calls made with the OpenAI, Anthropic and Google Gen AI Python clients, and boto3's
Bedrock `converse`, with or without OpenTelemetry.

`instrument()` patches the client classes once, so every client the app creates is covered;
`modelsure.init()` calls it. `wrap(client)` does the same for one client object, for apps that
prefer to opt in client by client. Both are safe together: a call is captured once.

The wrappers time the call, hand the original result back untouched, and record the call after
it returns. Streams are handed back inside a thin proxy that times the first piece of the answer
and records the call when the stream ends (or is closed early, tagged `stopped-early`). Errors
raised by the client pass straight through; errors inside ModelSure are swallowed.
"""

from __future__ import annotations

import contextvars
import functools
import importlib
import importlib.util
import inspect
import logging
import sys
import time
from collections.abc import AsyncIterator, Callable, Iterator
from typing import Any, TypeVar

from . import runtime
from .adapters import (
    Accumulator,
    Adapter,
    AnthropicMessages,
    GoogleGenAI,
    OpenAIChat,
    OpenAIResponses,
    Request,
)
from .bedrock import instrument_bedrock, uninstrument_bedrock
from .record import TAG_STREAM, Call

log = logging.getLogger("modelsure")

T = TypeVar("T")

# Set while an original client method runs, so a patched class method called from a wrapped
# client (or the reverse) does not record the same call twice.
_inside: contextvars.ContextVar[bool] = contextvars.ContextVar("modelsure_inside", default=False)

_ORIGINAL = "__modelsure_original__"

# (module, class, method, adapter, kind). `kind` is "call" for create(), "stream" for a method that
# always streams, "manager" for Anthropic's stream() context manager.
_CLASS_TARGETS: tuple[tuple[str, str, str, Callable[[], Adapter], str], ...] = (
    ("openai.resources.chat.completions", "Completions", "create", OpenAIChat, "call"),
    ("openai.resources.chat.completions", "AsyncCompletions", "create", OpenAIChat, "call"),
    ("openai.resources.responses", "Responses", "create", OpenAIResponses, "call"),
    ("openai.resources.responses", "AsyncResponses", "create", OpenAIResponses, "call"),
    ("anthropic.resources.messages", "Messages", "create", AnthropicMessages, "call"),
    ("anthropic.resources.messages", "AsyncMessages", "create", AnthropicMessages, "call"),
    ("anthropic.resources.messages", "Messages", "stream", AnthropicMessages, "manager"),
    ("anthropic.resources.messages", "AsyncMessages", "stream", AnthropicMessages, "manager"),
    ("google.genai.models", "Models", "generate_content", GoogleGenAI, "call"),
    ("google.genai.models", "Models", "generate_content_stream", GoogleGenAI, "stream"),
    ("google.genai.models", "AsyncModels", "generate_content", GoogleGenAI, "call"),
    ("google.genai.models", "AsyncModels", "generate_content_stream", GoogleGenAI, "stream"),
)

# For wrap(client): (client package, attribute path, method, adapter, kind).
_CLIENT_TARGETS: tuple[tuple[str, tuple[str, ...], str, Callable[[], Adapter], str], ...] = (
    ("openai", ("chat", "completions"), "create", OpenAIChat, "call"),
    ("openai", ("responses",), "create", OpenAIResponses, "call"),
    ("anthropic", ("messages",), "create", AnthropicMessages, "call"),
    ("anthropic", ("messages",), "stream", AnthropicMessages, "manager"),
    ("google", ("models",), "generate_content", GoogleGenAI, "call"),
    ("google", ("models",), "generate_content_stream", GoogleGenAI, "stream"),
)

#: Providers whose client classes are patched. The span processor skips their spans.
patched_providers: set[str] = set()


def instrument() -> list[str]:
    """Patch the installed client classes. Returns what was patched."""
    done: list[str] = []
    for module_name, class_name, method, make_adapter, kind in _CLASS_TARGETS:
        if not _installed(module_name):
            continue
        try:
            cls = getattr(importlib.import_module(module_name), class_name)
            original = cls.__dict__[method]
        except Exception:
            continue  # A client version without this API.
        if hasattr(original, _ORIGINAL):
            done.append(f"{class_name}.{method}")
            continue
        adapter = make_adapter()
        setattr(cls, method, _wrapper(original, adapter, kind))
        patched_providers.add(adapter.provider)
        done.append(f"{class_name}.{method}")
    if instrument_bedrock():
        patched_providers.add("bedrock")
        done.append("bedrock-runtime.converse")
    return done


def _installed(module_name: str) -> bool:
    try:
        return importlib.util.find_spec(module_name) is not None
    except ImportError:
        return False  # A parent package (`google`) is installed but this module is not.


def uninstrument() -> None:
    """Undo `instrument()`. Mostly for tests."""
    for module_name, class_name, method, _, _ in _CLASS_TARGETS:
        try:
            cls = getattr(importlib.import_module(module_name), class_name)
        except Exception:
            continue
        current = cls.__dict__.get(method)
        if current is not None and hasattr(current, _ORIGINAL):
            setattr(cls, method, getattr(current, _ORIGINAL))
    uninstrument_bedrock()
    patched_providers.clear()


def wrap(client: T, *, workload: str | None = None) -> T:
    """Capture every call made through this OpenAI, Anthropic or Google Gen AI client.

    Returns the same client.

    `workload` names calls through this client that do not name their own.

    ```python
    client = modelsure.sdk.wrap(OpenAI(), workload="support-triage")
    ```
    """
    module = type(client).__module__
    package = "google" if module.startswith("google.genai") else module.split(".")[0]
    wrapped = False
    for target_package, path, method, make_adapter, kind in _CLIENT_TARGETS:
        if package != target_package:
            continue
        resource: Any = client
        try:
            for name in path:
                resource = getattr(resource, name)
            bound = getattr(resource, method)
        except AttributeError:
            continue
        if workload or not hasattr(bound, _ORIGINAL):
            setattr(resource, method, _wrapper(bound, make_adapter(), kind, workload))
        wrapped = True
    if not wrapped:
        log.warning(
            "modelsure.sdk.wrap(): %s is not an OpenAI, Anthropic or Google Gen AI client; "
            "left as it is.",
            type(client),
        )
    return client


def _wrapper(
    original: Callable[..., Any], adapter: Adapter, kind: str, workload: str | None = None
) -> Callable[..., Any]:
    if kind == "manager":

        @functools.wraps(original)
        def stream_manager(*args: Any, **kwargs: Any) -> Any:
            pending = _Pending.begin(adapter, kwargs, streaming=True, workload=workload)
            if pending is None:
                return original(*args, **kwargs)
            token = _inside.set(True)
            try:
                manager = original(*args, **kwargs)
            finally:
                _inside.reset(token)
            return _ManagerProxy(manager, pending)

        wrapper: Callable[..., Any] = stream_manager
    else:
        # Async client methods are plain functions that return a coroutine, so tell them apart by
        # what they return rather than by how they are declared.
        streaming = kind == "stream"

        @functools.wraps(original)
        def call(*args: Any, **kwargs: Any) -> Any:
            pending = _Pending.begin(adapter, kwargs, streaming=streaming, workload=workload)
            if pending is None:
                return original(*args, **kwargs)
            token = _inside.set(True)
            try:
                result = original(*args, **kwargs)
            finally:
                _inside.reset(token)
            if inspect.isawaitable(result):
                return _observe_later(result, pending)
            return pending.observe(result, is_async=False)

        wrapper = call
    setattr(wrapper, _ORIGINAL, original)
    return wrapper


async def _observe_later(result: Any, pending: _Pending) -> Any:
    return pending.observe(await result, is_async=True)


class _Pending:
    """One call in progress: the request, the clock, and how to record it when it ends."""

    def __init__(self, rt: runtime.Runtime, adapter: Adapter, request: Request) -> None:
        self.rt = rt
        self.adapter = adapter
        self.request = request
        self.restart()

    @classmethod
    def begin(
        cls,
        adapter: Adapter,
        kwargs: dict[str, Any],
        *,
        streaming: bool = False,
        workload: str | None = None,
    ) -> _Pending | None:
        rt = runtime.current()
        if rt is None or _inside.get():
            return None
        try:
            request = adapter.request(kwargs)
            request.streaming = request.streaming or streaming
            request.workload = request.workload or workload
            return cls(rt, adapter, request)
        except Exception:
            log.debug("modelsure: could not read a request", exc_info=True)
            return None

    def restart(self) -> None:
        self.started_at = time.time()
        self._t0 = time.perf_counter()

    def elapsed_ms(self) -> float:
        return (time.perf_counter() - self._t0) * 1000

    def observe(self, result: Any, *, is_async: bool) -> Any:
        """Record a finished call, or hand back a stream proxy that records when the stream ends."""
        try:
            if self.request.streaming:
                tracker = _Tracker(self)
                return _AsyncStream(result, tracker) if is_async else _SyncStream(result, tracker)
            self.record(lambda call: self.adapter.finish(call, result))
        except Exception:
            log.debug("modelsure: could not record a call", exc_info=True)
        return result

    def record(
        self,
        fill: Callable[[Call], str | None],
        *,
        first_token_ms: float | None = None,
        stopped_early: bool = False,
    ) -> None:
        req = self.request
        call = Call(
            model=req.model,
            provider=self.adapter.provider,
            started_at=self.started_at,
            total_ms=self.elapsed_ms(),
            first_token_ms=first_token_ms,
            streaming=req.streaming,
            tools=req.tools,
        )
        content = fill(call)
        if stopped_early:
            call.tags[TAG_STREAM] = "stopped-early"
        self.rt.capture(
            call,
            messages=req.messages,
            system=req.system,
            content=content,
            explicit_workload=req.workload,
            framework_workload=enclosing_span_workload(),
        )


def enclosing_span_workload() -> str | None:
    """Tell the span processor a client recorded a call here; get the workload spans name."""
    otel = sys.modules.get("modelsure.sdk.otel")
    if otel is None:
        return None
    try:
        name: str | None = otel.claim_current_span()
    except Exception:
        log.debug("modelsure: could not read the current span", exc_info=True)
        return None
    return name


class _Tracker:
    """Feeds stream events to the adapter's accumulator and records the call once, at the end."""

    def __init__(self, pending: _Pending) -> None:
        self.pending = pending
        self.acc: Accumulator = pending.adapter.stream()
        self.first_token_ms: float | None = None
        self.ended = False

    def feed(self, event: Any) -> None:
        try:
            if self.acc.feed(event) and self.first_token_ms is None:
                self.first_token_ms = self.pending.elapsed_ms()
        except Exception:
            log.debug("modelsure: could not read a stream event", exc_info=True)

    def end(self, *, complete: bool) -> None:
        if self.ended:
            return
        self.ended = True
        try:
            self.pending.record(
                self.acc.finish, first_token_ms=self.first_token_ms, stopped_early=not complete
            )
        except Exception:
            log.debug("modelsure: could not record a stream", exc_info=True)


class _SyncStream:
    """Behaves like the client's stream; records the call when it is read to the end or closed."""

    def __init__(self, stream: Any, tracker: _Tracker) -> None:
        self._stream = stream
        self._tracker = tracker
        self._it: Iterator[Any] | None = None

    def __iter__(self) -> _SyncStream:
        return self

    def __next__(self) -> Any:
        if self._it is None:
            self._it = iter(self._stream)
        try:
            event = next(self._it)
        except StopIteration:
            self._tracker.end(complete=True)
            raise
        self._tracker.feed(event)
        return event

    def close(self) -> None:
        try:
            self._stream.close()
        finally:
            self._tracker.end(complete=False)

    def __enter__(self) -> _SyncStream:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._stream, name)


class _AsyncStream:
    """The async twin of `_SyncStream`."""

    def __init__(self, stream: Any, tracker: _Tracker) -> None:
        self._stream = stream
        self._tracker = tracker
        self._it: AsyncIterator[Any] | None = None

    def __aiter__(self) -> _AsyncStream:
        return self

    async def __anext__(self) -> Any:
        if self._it is None:
            self._it = self._stream.__aiter__()
        try:
            event = await self._it.__anext__()
        except StopAsyncIteration:
            self._tracker.end(complete=True)
            raise
        self._tracker.feed(event)
        return event

    async def close(self) -> None:
        try:
            await self._stream.close()
        finally:
            self._tracker.end(complete=False)

    async def __aenter__(self) -> _AsyncStream:
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.close()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._stream, name)


class _ManagerProxy:
    """Wraps Anthropic's `messages.stream()` manager. The request, and timing, start on enter."""

    def __init__(self, manager: Any, pending: _Pending) -> None:
        self._manager = manager
        self._pending = pending
        self._tracker: _Tracker | None = None

    def __enter__(self) -> Any:
        self._pending.restart()
        stream = self._manager.__enter__()
        self._tap(stream, is_async=False)
        return stream

    def __exit__(self, *exc: Any) -> Any:
        try:
            return self._manager.__exit__(*exc)
        finally:
            if self._tracker is not None:
                self._tracker.end(complete=False)

    async def __aenter__(self) -> Any:
        self._pending.restart()
        stream = await self._manager.__aenter__()
        self._tap(stream, is_async=True)
        return stream

    async def __aexit__(self, *exc: Any) -> Any:
        try:
            return await self._manager.__aexit__(*exc)
        finally:
            if self._tracker is not None:
                self._tracker.end(complete=False)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._manager, name)

    def _tap(self, stream: Any, *, is_async: bool) -> None:
        # Every way of reading the helper stream (iterating, text_stream, get_final_message) pulls
        # from its `_iterator`, so wrapping that one generator sees every event exactly once.
        try:
            source = stream._iterator
            tracker = _Tracker(self._pending)
            stream._iterator = (
                _tap_async(source, tracker) if is_async else _tap_sync(source, tracker)
            )
            self._tracker = tracker
        except Exception:
            log.debug("modelsure: could not follow this Anthropic stream", exc_info=True)


def _tap_sync(source: Iterator[Any], tracker: _Tracker) -> Iterator[Any]:
    for event in source:
        tracker.feed(event)
        yield event
    tracker.end(complete=True)


async def _tap_async(source: AsyncIterator[Any], tracker: _Tracker) -> AsyncIterator[Any]:
    async for event in source:
        tracker.feed(event)
        yield event
    tracker.end(complete=True)
