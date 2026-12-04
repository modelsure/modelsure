"""An app server on a temporary data folder, reached from 127.0.0.1 like a local browser."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from fakes import make_calls, native_batch
from modelsure.api.app import create_app
from modelsure.config import Settings
from modelsure.store import Store
from modelsure.worker import Worker

LOCAL = ("127.0.0.1", 50123)


def drain(store: Store, settings: Settings) -> None:
    """Run every queued job to the end, as the worker beside ``modelsure serve`` would."""
    asyncio.run(Worker(store, settings).run_until_idle())


def jsonl(calls: int = 420) -> bytes:
    """Synthetic traffic for three workloads, one native request per line."""
    lines = (json.dumps(r) for r in native_batch(make_calls(calls))["requests"])
    return ("\n".join(lines) + "\n").encode()


@pytest.fixture
def app_dir(tmp_path: Path) -> Path:
    """A stand-in for the built web app: an index page and one hashed asset."""
    root = tmp_path / "web"
    (root / "assets").mkdir(parents=True)
    (root / "index.html").write_text(
        "<!doctype html><html><head><title>ModelSure</title></head><body></body></html>"
    )
    (root / "assets" / "index-abc123.js").write_text("console.log('app')")
    (root / "favicon.svg").write_text("<svg/>")
    return root


@pytest.fixture
def client(settings: Settings, store: Store, app_dir: Path) -> Iterator[TestClient]:
    with TestClient(
        create_app(settings, store, app_dir=app_dir), base_url="http://localhost:4000", client=LOCAL
    ) as test_client:
        yield test_client
