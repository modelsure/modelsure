"""Shared fixtures: an isolated data folder, settings pointing at the fake endpoint, a store."""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator
from pathlib import Path

import pytest
from sqlalchemy import create_engine

from fakes import FAKE_PRICES, FakeOpenAI, start_fake_openai
from modelsure.config import Settings, load_settings
from modelsure.store import Store


@pytest.fixture(autouse=True)
def _offline(monkeypatch: pytest.MonkeyPatch) -> None:
    """Never reach the network for the model feed, and never read a developer's own config."""
    monkeypatch.setenv("MODELSURE_FEED", "off")
    monkeypatch.delenv("MODELSURE_CONFIG", raising=False)
    monkeypatch.delenv("OPENAI_BASE_URL", raising=False)


@pytest.fixture(scope="session")
def fake_openai() -> Iterator[FakeOpenAI]:
    fake = start_fake_openai()
    yield fake
    fake.stop()


def make_settings(data_dir: Path, base_url: str, **overrides: object) -> Settings:
    """Settings for one test: data in ``data_dir``, every model on the fake endpoint."""
    raw: dict[str, object] = {
        "data_dir": str(data_dir),
        "endpoints": [
            {"name": "default", "base_url": base_url, "max_concurrency": 8, "timeout_s": 10}
        ],
        "judge": {"models": [{"model": "fake-judge", "provider": "initech", "open_weight": False}]},
        "prices": FAKE_PRICES,
        "ingest": {"body_sample_rate": 1.0},
        "bench": {"noise_floor_cases": 10},
        "worker": {"poll_interval_s": 0.05},
    }
    raw.update(overrides)
    return Settings.model_validate(raw)


@pytest.fixture
def database_url() -> Iterator[str | None]:
    """A fresh Postgres database per test when ``MODELSURE_TEST_DATABASE_URL`` is set, else None.

    The URL names a server and a database to connect to for creating and dropping the test ones.
    Without it every test uses its own SQLite file.
    """
    admin_url = os.environ.get("MODELSURE_TEST_DATABASE_URL")
    if not admin_url:
        yield None
        return
    from sqlalchemy import make_url, text

    from modelsure.store.repo import postgres_url

    name = f"modelsure_test_{uuid.uuid4().hex[:12]}"
    admin = create_engine(postgres_url(admin_url), isolation_level="AUTOCOMMIT")
    with admin.connect() as conn:
        conn.execute(text(f'CREATE DATABASE "{name}"'))
    try:
        yield (
            make_url(postgres_url(admin_url))
            .set(database=name)
            .render_as_string(hide_password=False)
        )
    finally:
        with admin.connect() as conn:
            conn.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
        admin.dispose()


@pytest.fixture
def settings(tmp_path: Path, fake_openai: FakeOpenAI, database_url: str | None) -> Settings:
    overrides: dict[str, object] = {"database_url": database_url} if database_url else {}
    return make_settings(tmp_path / "data", fake_openai.base_url, **overrides)


@pytest.fixture
def store(settings: Settings) -> Iterator[Store]:
    opened = Store.open(settings)
    yield opened
    opened.close()


@pytest.fixture
def default_settings(tmp_path: Path) -> Settings:
    """Settings exactly as a fresh install would have them, with data in a temporary folder."""
    return load_settings(env={"MODELSURE_DATA_DIR": str(tmp_path / "fresh")})
