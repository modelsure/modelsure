"""What leaves the process: sampled bodies, metadata for the rest, size limits, and settings."""

from __future__ import annotations

import os
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

import openai
import pytest

from modelsure import sdk
from modelsure.sdk.config import base_endpoint

from .servers import Ingest

Start = Callable[..., sdk.Runtime]


def ask(provider: str, text: str = "Hi") -> None:
    client = openai.OpenAI(api_key="test", base_url=f"{provider}/v1", max_retries=0)
    client.chat.completions.create(
        model="gpt-test",
        messages=[{"role": "user", "content": text}],
        tools=[
            {
                "type": "function",
                "function": {"name": "get_weather", "parameters": {"type": "object"}},
            }
        ],
    )


def test_sampled_out_requests_are_metadata_only(
    ingest: Ingest, provider: str, start: Start
) -> None:
    start(sample=0.0)
    ask(provider, "secret plans")
    assert sdk.flush()
    [request] = ingest.requests
    assert request["metadata_only"] is True
    assert "messages" not in request
    assert request["response"] == {"tool_calls": [{"name": "get_weather"}]}
    assert request["usage"]["input_tokens"] == 12
    assert "secret plans" not in str(ingest.batches)


def test_daily_cap_holds_across_many_calls(ingest: Ingest, provider: str, start: Start) -> None:
    start(sample=1.0, max_bodies_per_workload_per_day=3, workload="capped")
    for _ in range(30):
        ask(provider)
    assert sdk.flush()
    kept = [r for r in ingest.requests if not r.get("metadata_only")]
    assert len(ingest.requests) == 30  # Every call is counted...
    assert len(kept) <= 3  # ...and no more than the cap keep their bodies.


def test_bodies_over_the_size_limit_are_sent_as_metadata(
    ingest: Ingest, provider: str, start: Start
) -> None:
    start(max_body_bytes=1_000)
    ask(provider, "x" * 5_000)
    assert sdk.flush()
    [request] = ingest.requests
    assert request["metadata_only"] is True
    assert request["tags"]["modelsure.body"] == "over-max-body-bytes"


def test_scrubbing_can_be_turned_off_or_extended(
    ingest: Ingest, provider: str, start: Start
) -> None:
    start(scrub=False)
    ask(provider, "ada@example.com")
    start(scrub=lambda text: text.replace("Paris", "[city]"))
    ask(provider, "ada@example.com in Paris")
    assert sdk.flush()
    raw, custom = ingest.requests
    assert raw["messages"][0]["content"] == "ada@example.com"
    assert custom["messages"][0]["content"] == "[redacted:email] in [city]"


def test_settings_come_from_the_environment(
    monkeypatch: pytest.MonkeyPatch, ingest: Ingest, provider: str
) -> None:
    monkeypatch.setenv("MODELSURE_ENDPOINT", ingest.url + "/otlp/v1/traces")
    monkeypatch.setenv("MODELSURE_INGEST_KEY", "from-docs-variable")
    rt = sdk.init(sample=1.0)
    assert rt is not None
    assert rt.settings.ingest_url == ingest.url + "/ingest/v1/requests"
    ask(provider)
    assert sdk.flush()
    assert ingest.headers[0]["Authorization"] == "Bearer from-docs-variable"


def test_api_key_variable_wins_over_the_older_name(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MODELSURE_API_KEY", "new")
    monkeypatch.setenv("MODELSURE_INGEST_KEY", "old")
    rt = sdk.init(endpoint="http://localhost:9")
    assert rt is not None
    assert rt.settings.api_key == "new"


@pytest.mark.parametrize(
    ("pasted", "base"),
    [
        ("https://ingest.us.modelsure.dev", "https://ingest.us.modelsure.dev"),
        ("https://app.modelsure.dev/otlp/v1/traces", "https://app.modelsure.dev"),
        ("http://modelsure.internal:4318/v1/traces", "http://modelsure.internal:4318"),
        ("http://localhost:4318/ingest/v1/requests/", "http://localhost:4318"),
    ],
)
def test_any_pasted_modelsure_url_works(pasted: str, base: str) -> None:
    assert base_endpoint(pasted) == base


@pytest.mark.parametrize(
    ("options", "message"),
    [
        ({"sample": 5}, "between 0 and 1"),
        ({"endpoint": "ingest.modelsure.dev"}, "not an http(s) URL"),
        ({"max_body_bytes": 0}, "positive number of bytes"),
    ],
)
def test_impossible_settings_say_what_to_do(options: dict[str, object], message: str) -> None:
    with pytest.raises(ValueError, match=message.replace("(", r"\(").replace(")", r"\)")):
        sdk.init(**options)  # type: ignore[arg-type]


def test_a_remote_endpoint_without_a_key_warns(caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level("WARNING", logger="modelsure"):
        sdk.init(endpoint="https://ingest.us.modelsure.dev")
    assert "no ingest key for" in caplog.text and "MODELSURE_API_KEY" in caplog.text


def test_importing_the_sdk_loads_only_the_standard_library() -> None:
    code = (
        "import sys, modelsure.sdk\n"
        "heavy = {'openai', 'anthropic', 'opentelemetry', 'httpx', 'fastapi', 'pydantic'}\n"
        "print(sorted({m.split('.')[0] for m in sys.modules} & heavy))"
    )
    env = {**os.environ, "PYTHONPATH": str(Path(sdk.__file__).parents[2])}
    out = subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, env=env, check=True
    )
    assert out.stdout.strip() == "[]"
