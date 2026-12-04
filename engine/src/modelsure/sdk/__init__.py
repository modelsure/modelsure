"""Send a copy of your app's model calls to ModelSure, without getting in their way.

```python
import modelsure

modelsure.init()          # reads MODELSURE_API_KEY and MODELSURE_ENDPOINT
```

After `init()`, calls made with the OpenAI and Anthropic Python clients are captured, streams
included, and so are GenAI spans from any OpenTelemetry instrumentation the app already runs.
Every call is sent as metadata (model, tokens, time, workload); a capped share also keeps its prompt
and answer, scrubbed of secrets and personal data before it leaves the process. Sending happens on a
background thread: the SDK never raises into a model call and never waits on the network.

This module imports nothing outside the standard library until `init()` runs.
"""

from __future__ import annotations

import atexit
import logging
from collections.abc import Iterable, Mapping
from typing import TYPE_CHECKING, Any

from . import runtime
from .config import (
    DEFAULT_MAX_BODIES_PER_WORKLOAD_PER_DAY,
    DEFAULT_MAX_BODY_BYTES,
    DEFAULT_SAMPLE,
    resolve,
)
from .instrument import instrument, wrap
from .runtime import Runtime, workload
from .scrub import Scrubber, scrub_text
from .transport import TransportOptions

if TYPE_CHECKING:
    from .otel import ModelSureSpanProcessor

__all__ = [
    "ModelSureSpanProcessor",
    "Runtime",
    "Scrubber",
    "flush",
    "init",
    "scrub_text",
    "shutdown",
    "workload",
    "wrap",
]

log = logging.getLogger("modelsure")
log.addHandler(logging.NullHandler())

_atexit_registered = False


def init(
    api_key: str | None = None,
    endpoint: str | None = None,
    workload: str | None = None,
    tags: Mapping[str, str] | None = None,
    sample: float = DEFAULT_SAMPLE,
    max_bodies_per_workload_per_day: int = DEFAULT_MAX_BODIES_PER_WORKLOAD_PER_DAY,
    scrub: bool | Scrubber | Iterable[Scrubber] = True,
    enabled: bool = True,
    *,
    max_body_bytes: int = DEFAULT_MAX_BODY_BYTES,
    instrument_clients: bool = True,
    set_tracer_provider: bool = False,
    transport: TransportOptions | None = None,
) -> Runtime | None:
    """Start sending copies of model calls to ModelSure. Call once, at startup.

    Args:
        api_key: Connection key. Defaults to `MODELSURE_API_KEY` (or `MODELSURE_INGEST_KEY`).
            Not needed for a ModelSure server on localhost.
        endpoint: Where to send. Defaults to `MODELSURE_ENDPOINT`, then `http://localhost:4318`.
            Any ModelSure URL works, including the OTLP traces URL shown in Traffic → Connect.
        workload: Name for calls that do not name their own (see `workload()`).
        tags: Added to every call, for example `{"service": "billing"}`.
        sample: The most of traffic that keeps prompt and answer, from 0 to 1. Default 5%.
        max_bodies_per_workload_per_day: The daily cap on prompts and answers kept per workload.
            With `sample`, the smaller wins. Every call is still counted from its metadata.
        scrub: Mask secrets and personal data (default). `False` turns it off; a function, or a
            list of them, adds your own masking after the built-in rules.
        enabled: `False` makes `init()` do nothing, for tests and local runs.
        max_body_bytes: Prompts and answers larger than this are sent as metadata only.
        instrument_clients: Patch the OpenAI and Anthropic client classes. Turn off to opt in per
            client with `wrap()`.
        set_tracer_provider: With no OpenTelemetry tracer provider set, create one carrying only
            ModelSure's processor. Off by default: the SDK never takes over tracing unasked.
        transport: Queue, batch and retry limits.

    Returns:
        The running `Runtime`, or None when disabled.

    It never changes `OTEL_EXPORTER_OTLP_ENDPOINT` or replaces a tracer provider: with OpenTelemetry
    set up, it adds one more span processor and leaves yours as they are.
    """
    global _atexit_registered
    if not enabled:
        shutdown()
        return None
    settings = resolve(
        api_key=api_key,
        endpoint=endpoint,
        workload=workload,
        tags=tags,
        sample=sample,
        max_bodies_per_workload_per_day=max_bodies_per_workload_per_day,
        max_body_bytes=max_body_bytes,
        scrub=scrub,
    )
    if settings.api_key is None and not settings.is_local:
        log.warning(
            "modelsure: no connection key for %s. Set MODELSURE_API_KEY (Traffic → Connect → "
            "Create a connection key); until then ModelSure will refuse the requests.",
            settings.endpoint,
        )
    previous = runtime.install(Runtime(settings, transport))
    if previous is not None:
        previous.shutdown(timeout_s=2.0)
    if instrument_clients:
        instrument()
    _attach_span_processor(create=set_tracer_provider)
    if not _atexit_registered:
        atexit.register(shutdown, 2.0)
        _atexit_registered = True
    return runtime.current()


def flush(timeout_s: float = 5.0) -> bool:
    """Send everything captured so far. True if it all went out within `timeout_s`."""
    rt = runtime.current()
    return rt.flush(timeout_s) if rt is not None else True


def shutdown(timeout_s: float = 5.0) -> None:
    """Send what is queued, then stop. Calls after this are not captured until `init()` again."""
    previous = runtime.install(None)
    if previous is not None:
        previous.shutdown(timeout_s)


def _attach_span_processor(*, create: bool) -> bool:
    try:
        from opentelemetry import trace

        from .otel import ModelSureSpanProcessor
    except ImportError:
        return False  # OpenTelemetry (API and SDK) is not installed; the client patches still work.

    provider: Any = trace.get_tracer_provider()
    if not hasattr(provider, "add_span_processor"):
        if not create:
            return False
        from opentelemetry.sdk.trace import TracerProvider

        provider = TracerProvider()
        trace.set_tracer_provider(provider)
    if getattr(provider, "_modelsure_processor", None) is None:
        processor = ModelSureSpanProcessor()
        provider.add_span_processor(processor)
        provider._modelsure_processor = processor
    return True


def __getattr__(name: str) -> Any:
    if name == "ModelSureSpanProcessor":
        from .otel import ModelSureSpanProcessor

        return ModelSureSpanProcessor
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
