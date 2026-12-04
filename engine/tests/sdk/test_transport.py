"""The sender never raises into the app, never blocks it, and gives up gracefully."""

from __future__ import annotations

import socket
import time
from collections.abc import Callable

import openai
import pytest

from modelsure import sdk
from modelsure.sdk.record import Call
from modelsure.sdk.transport import Transport, TransportOptions

from .servers import FAST, Ingest

Start = Callable[..., sdk.Runtime]


def closed_port() -> str:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return f"http://127.0.0.1:{s.getsockname()[1]}"


def call(n: int = 0) -> Call:
    return Call(model=f"m{n}", provider=None, started_at=time.time(), total_ms=1.0)


def serialize(c: Call) -> dict[str, object]:
    return {"model": c.model}


def test_calls_stay_fast_when_modelsure_is_down(provider: str) -> None:
    sdk.init(endpoint=closed_port(), api_key="k", sample=1.0, transport=FAST)
    client = openai.OpenAI(api_key="test", base_url=f"{provider}/v1", max_retries=0)
    client.chat.completions.create(
        model="gpt-test", messages=[{"role": "user", "content": "warm up"}]
    )

    started = time.perf_counter()
    for _ in range(20):
        client.chat.completions.create(
            model="gpt-test", messages=[{"role": "user", "content": "Hi"}]
        )
    per_call = (time.perf_counter() - started) / 20
    assert per_call < 0.25  # The fake provider answers in a few ms; the SDK adds no network wait.
    assert sdk.flush(timeout_s=0.3) is False


def test_an_unresolvable_host_does_not_raise(provider: str) -> None:
    sdk.init(endpoint="http://modelsure.invalid", api_key="k", sample=1.0, transport=FAST)
    client = openai.OpenAI(api_key="test", base_url=f"{provider}/v1", max_retries=0)
    reply = client.chat.completions.create(
        model="gpt-test", messages=[{"role": "user", "content": "Hi"}]
    )
    assert reply.choices[0].message.content == "Hello there"


def test_a_full_queue_drops_the_oldest(monkeypatch: pytest.MonkeyPatch) -> None:
    transport = Transport(closed_port(), None, serialize, TransportOptions(max_queue=3))
    monkeypatch.setattr(transport, "_start", lambda: None)  # Hold the sender so the queue fills.
    for n in range(5):
        transport.submit(call(n))
    assert [c.model for c in transport._queue] == ["m2", "m3", "m4"]
    assert transport.dropped == 2


def test_server_errors_are_retried(ingest: Ingest) -> None:
    ingest.statuses = [503, 429]
    transport = Transport(ingest.url + "/ingest/v1/requests", "k", serialize, FAST)
    transport.submit(call())
    assert transport.flush(timeout_s=5.0)
    assert [r["model"] for r in ingest.requests] == ["m0"]
    assert transport.sent == 1
    transport.shutdown()


def test_a_refused_key_is_not_retried(ingest: Ingest) -> None:
    ingest.statuses = [401]
    transport = Transport(ingest.url + "/ingest/v1/requests", "wrong", serialize, FAST)
    transport.submit(call())
    assert transport.flush(timeout_s=5.0) is False
    assert ingest.requests == []
    assert transport.dropped == 1
    transport.shutdown()


def test_large_batches_are_split(ingest: Ingest) -> None:
    options = TransportOptions(max_batch_bytes=200, interval_s=0.05)
    transport = Transport(
        ingest.url + "/ingest/v1/requests",
        None,
        lambda c: {"model": c.model, "pad": "x" * 80},
        options,
    )
    for n in range(6):
        transport.submit(call(n))
    assert transport.flush()
    assert len(ingest.requests) == 6
    assert len(ingest.batches) >= 3
    transport.shutdown()


def test_submit_after_shutdown_is_ignored(ingest: Ingest) -> None:
    transport = Transport(ingest.url + "/ingest/v1/requests", None, serialize, FAST)
    transport.shutdown()
    transport.submit(call())
    assert ingest.requests == []
