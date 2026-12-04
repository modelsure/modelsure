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
from typing import Any

from .config import Settings
from .record import Call, jsonable, to_wire, workload_key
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
        system: Any = None,
        content: Any = None,
        sample_key: str | None = None,
        explicit_workload: str | None = None,
    ) -> None:
        """Count one call, keep its body if sampled, and queue it. Never raises.

        `messages` and `content` may be functions, called only when the body is kept, so the
        cost of reading a body is paid for the sampled share alone.
        """
        try:
            call.workload = explicit_workload or _workload.get() or self.settings.workload
            call.tags = {**self.settings.tags, **call.tags}
            key = workload_key(call.workload, system, call.tools)
            call.keep_body = self.sampler.keep(key, sample_key or call.id)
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
        return to_wire(call, scrub=s.scrub, scrubbers=s.scrubbers, max_body_bytes=s.max_body_bytes)

    def flush(self, timeout_s: float = 5.0) -> bool:
        return self.transport.flush(timeout_s)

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
