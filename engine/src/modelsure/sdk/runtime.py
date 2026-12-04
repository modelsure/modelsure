"""The running SDK: settings, sampler and sender, plus the one global instance `init()` installs.

Everything that captures calls (client wrappers, the span processor) goes through `capture()`,
which decides whether the body is kept, snapshots it if so, and queues the call. Nothing here may
raise into the app: `capture()` swallows its own errors.
"""

from __future__ import annotations

import contextvars
import logging
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any

from .config import Settings
from .record import Call, jsonable, to_wire, workload_fingerprint
from .sampling import BodySampler
from .transport import Transport, TransportOptions

log = logging.getLogger("modelsure")

_workload: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "modelsure_workload", default=None
)


@contextmanager
def workload(name: str) -> Iterator[None]:
    """Name the workload for every model call made inside the block.

    ```python
    with modelsure.sdk.workload("support-triage"):
        client.chat.completions.create(...)
    ```
    """
    token = _workload.set(name)
    try:
        yield
    finally:
        _workload.reset(token)


@dataclass(frozen=True)
class Status:
    """What happened to captured calls so far. `last_error` says why calls were lost, if any."""

    sent: int = 0
    dropped: int = 0
    queued: int = 0
    last_error: str | None = None


class Runtime:
    """One configured SDK instance. `init()` makes one and installs it as the current one."""

    def __init__(
        self, settings: Settings, transport_options: TransportOptions | None = None
    ) -> None:
        self.settings = settings
        self.sampler = BodySampler(settings.sample, settings.max_bodies_per_workload_per_day)
        self.transport = Transport(
            settings.ingest_url,
            settings.api_key,
            self._serialize,
            transport_options,
            user_agent=f"modelsure-python/{_version()}",
        )

    def capture(
        self,
        call: Call,
        *,
        messages: Any = None,
        system: str = "",
        content: Any = None,
        sample_key: str | None = None,
        explicit_workload: str | None = None,
        framework_workload: str | None = None,
        body: bool = True,
    ) -> None:
        """Count one call, keep its body if sampled, and queue it. Never raises.

        `messages` and `content` may be functions, called only when the body is kept, so the
        cost of reading a body is paid for the sampled share alone. `system` is the system prompt
        as text; only its fingerprint is sent unless the body is kept. `framework_workload` is
        the name LangChain or agent spans around the call give; `with workload()` beats it.
        `body=False` says the prompt and answer cannot be read (sent as metadata only).
        """
        try:
            call.workload = (
                explicit_workload or _workload.get() or framework_workload or self.settings.workload
            )
            call.tags = {**self.settings.tags, **call.tags}
            call.fingerprint = workload_fingerprint(system, call.tools)
            key = call.workload or f"fp:{call.fingerprint}"
            call.keep_body = body and self.sampler.keep(key, sample_key or call.id)
            if call.keep_body:
                messages = messages() if callable(messages) else messages
                content = content() if callable(content) else content
                call.messages = jsonable(messages) if messages is not None else []
                call.content = content if isinstance(content, str) else None
            else:
                call.messages = None
                call.content = None
            call.tools = jsonable(call.tools) if call.tools else None
            self.transport.submit(call)
        except Exception:
            log.debug("modelsure: could not capture a call", exc_info=True)

    def _serialize(self, call: Call) -> dict[str, Any]:
        s = self.settings
        return to_wire(
            call,
            scrub=s.scrub,
            scrubbers=s.scrubbers,
            max_body_bytes=s.max_body_bytes,
            rules=s.scrub_rules,
        )

    def flush(self, timeout_s: float = 5.0) -> bool:
        return self.transport.flush(timeout_s)

    def status(self) -> Status:
        t = self.transport
        return Status(sent=t.sent, dropped=t.dropped, queued=t.queued, last_error=t.last_error)

    def shutdown(self, timeout_s: float = 5.0) -> None:
        self.transport.shutdown(timeout_s)


_current: Runtime | None = None
_lock = threading.Lock()


def current() -> Runtime | None:
    """The runtime `init()` installed, or None when the SDK is off."""
    return _current


def install(runtime: Runtime | None) -> Runtime | None:
    """Make `runtime` current and return the one it replaced."""
    global _current
    with _lock:
        previous, _current = _current, runtime
    return previous


def _version() -> str:
    try:
        from importlib.metadata import version

        return version("modelsure")
    except Exception:
        return "0"
