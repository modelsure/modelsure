"""The real Python SDK, captured from a real OpenAI client, lands in the store through ingest."""

from __future__ import annotations

import socket
import threading
import time
from collections.abc import Iterator

import openai
import pytest
import uvicorn

from fakes import FakeOpenAI
from modelsure import sdk
from modelsure.config import Settings
from modelsure.ingest import create_ingest_app
from modelsure.sdk.instrument import uninstrument
from modelsure.sdk.transport import TransportOptions
from modelsure.store import DEFAULT_ORG, Store

FAST = TransportOptions(interval_s=0.05, backoff_s=0.01, max_backoff_s=0.05, timeout_s=5.0)


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@pytest.fixture
def ingest_url(store: Store, settings: Settings) -> Iterator[str]:
    port = free_port()
    config = uvicorn.Config(
        create_ingest_app(settings, store), host="127.0.0.1", port=port, log_level="warning"
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        assert time.monotonic() < deadline, "ingest server did not start"
        time.sleep(0.02)
    yield f"http://127.0.0.1:{port}"
    server.should_exit = True
    thread.join(timeout=5)


@pytest.fixture
def sdk_running() -> Iterator[None]:
    yield
    sdk.shutdown(timeout_s=2.0)
    uninstrument()


@pytest.mark.usefixtures("sdk_running")
def test_sdk_calls_are_stored(ingest_url: str, store: Store, fake_openai: FakeOpenAI) -> None:
    key, _ = store.create_ingest_key(DEFAULT_ORG, "sdk")
    sdk.init(api_key=key, endpoint=ingest_url, workload="ticket-triage", sample=1.0, transport=FAST)
    client = openai.OpenAI(api_key="test", base_url=fake_openai.base_url, max_retries=0)
    messages = [
        {"role": "system", "content": "Reply in JSON with a category."},
        {"role": "user", "content": "Charged twice, reach me at ada@example.com"},
    ]
    for _ in range(3):
        client.chat.completions.create(model="fake-base", messages=messages)  # type: ignore[arg-type]
    stream = client.chat.completions.create(
        model="fake-base",
        messages=messages,  # type: ignore[arg-type]
        stream=True,
        stream_options={"include_usage": True},
    )
    for _ in stream:
        pass
    assert sdk.flush(timeout_s=10.0)

    assert store.count_requests(DEFAULT_ORG) == {"requests": 4, "bodies": 4}
    [workload] = store.list_workloads(DEFAULT_ORG)
    assert workload["id"] == "ticket-triage"
    bodies = store.bodied_requests(DEFAULT_ORG, "ticket-triage")
    assert len(bodies) == 4
    body = store.request_body(bodies[0])
    assert "ada@example.com" not in str(body)
    assert body["messages"][0]["content"] == "Reply in JSON with a category."
