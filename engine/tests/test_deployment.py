"""What a container deployment relies on: database URLs, schema upgrades, health, blob layout,
retention, S3 storage and graceful shutdown."""

from __future__ import annotations

import asyncio
import io
import os
import signal
import subprocess
import sys
import threading
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from click.testing import CliRunner
from fastapi.testclient import TestClient

from fakes import make_calls, native_batch
from modelsure.actions import request_benchmark
from modelsure.cli import main
from modelsure.config import ConfigError, Settings, load_settings
from modelsure.ingest import IngestService, create_ingest_app
from modelsure.ingest.formats import parse_native
from modelsure.store import DEFAULT_ORG, Store
from modelsure.store.blobs import (
    BlobNotFoundError,
    GCSBlobStore,
    S3BlobStore,
    open_blob_store,
    retention_from_ref,
    snap_retention,
)
from modelsure.store.ids import utcnow
from modelsure.store.migrations import LATEST_VERSION, upgrade
from modelsure.store.repo import create_db_engine, postgres_url
from modelsure.worker import Worker


def test_postgres_urls_use_psycopg_and_keep_the_query() -> None:
    given = "postgresql://user:pass@db.internal/modelsure?sslmode=require"
    assert postgres_url(given) == (
        "postgresql+psycopg://user:pass@db.internal/modelsure?sslmode=require"
    )
    assert postgres_url("postgres://u@h/d").startswith("postgresql+psycopg://")
    assert postgres_url("postgresql+psycopg://u@h/d") == "postgresql+psycopg://u@h/d"
    engine = create_db_engine(given)
    assert engine.dialect.driver == "psycopg"
    assert engine.url.query["sslmode"] == "require"
    engine.dispose()


def test_cloud_sql_unix_socket_urls() -> None:
    given = "postgresql://modelsure:secret@/modelsure?host=/cloudsql/project:europe-west2:main"
    engine = create_db_engine(given)
    assert engine.dialect.driver == "psycopg"
    assert engine.url.host is None
    assert engine.url.query["host"] == "/cloudsql/project:europe-west2:main"
    engine.dispose()


def test_db_upgrade_is_repeatable_and_safe_in_parallel(tmp_path: Path) -> None:
    runner = CliRunner()
    args = ["--data-dir", str(tmp_path)]
    first = runner.invoke(main, [*args, "db", "upgrade"])
    assert first.exit_code == 0, first.output
    assert f"version {LATEST_VERSION}" in first.output
    assert runner.invoke(main, [*args, "db", "upgrade"]).exit_code == 0

    url = f"sqlite:///{tmp_path / 'parallel.db'}"
    results: list[int | BaseException] = []

    def run() -> None:
        engine = create_db_engine(url)
        try:
            results.append(upgrade(engine))
        except BaseException as error:  # collected and asserted below
            results.append(error)
        finally:
            engine.dispose()

    threads = [threading.Thread(target=run) for _ in range(6)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert results == [LATEST_VERSION] * 6


def test_health_in_ingest_mode(store: Store, settings: Settings) -> None:
    with TestClient(create_ingest_app(settings, store)) as client:
        response = client.get("/healthz")
    assert response.status_code == 200
    assert response.json()["database"] == "ok"


def test_health_reports_an_unreachable_database(store: Store, settings: Settings) -> None:
    from fastapi import FastAPI

    from modelsure.health import create_health_router
    from modelsure.ingest.router import quiet_telemetry

    unreachable = "postgresql://nobody:nothing@127.0.0.1:1/none?connect_timeout=2"
    broken = Store(create_db_engine(unreachable), store.blobs)
    app = FastAPI(**quiet_telemetry())
    app.include_router(create_health_router(broken))
    response = TestClient(app).get("/healthz")
    assert response.status_code == 503 and response.json()["ok"] is False


def test_server_settings_come_from_the_documented_variables(tmp_path: Path) -> None:
    settings = load_settings(
        env={
            "MODELSURE_DATA_DIR": str(tmp_path),
            "MODELSURE_SERVER__HOST": "0.0.0.0",
            "MODELSURE_SERVER__PORT": "8080",
            "MODELSURE_SERVER__INGEST_PORT": "8081",
            "MODELSURE_WORKER__SHUTDOWN_GRACE_S": "45",
            "MODELSURE_BLOB_URL": "s3://bucket/prefix",
        }
    )
    assert (settings.server.host, settings.server.port, settings.server.ingest_port) == (
        "0.0.0.0",
        8080,
        8081,
    )
    assert settings.worker.shutdown_grace_s == 45
    assert settings.resolved_blob_url == "s3://bucket/prefix"


# -- blob layout and retention ---------------------------------------------------------------


@pytest.mark.parametrize(
    ("days", "snapped"), [(0, 0), (1, 1), (2, 7), (7, 7), (8, 14), (30, 30), (45, 60), (90, 90)]
)
def test_retention_snaps_up(days: int, snapped: int) -> None:
    assert snap_retention(days) == snapped


def _ingest(store: Store, settings: Settings, count: int = 6) -> None:
    records, _ = parse_native(native_batch(make_calls(count)))
    IngestService(store, settings).ingest(DEFAULT_ORG, "native", "test", records, share_gate=False)


def test_blob_keys_follow_the_layout(store: Store, settings: Settings) -> None:
    store.set_body_retention_days(DEFAULT_ORG, 10)
    _ingest(store, settings)
    workload = store.list_workloads(DEFAULT_ORG)[0]["id"]
    ref = store.bodied_requests(DEFAULT_ORG, workload)[0]["blob_ref"]
    assert ref.startswith(f"requests/retain-14d/{DEFAULT_ORG}/{workload}/")
    assert retention_from_ref(ref) == 14
    assert (Path(settings.resolved_blob_url) / ref).is_file()


def test_benchmarks_are_stored_under_benchmarks(cli_workflow: Path) -> None:
    blobs = cli_workflow / "blobs"
    assert list((blobs / "benchmarks" / DEFAULT_ORG / "triage-support-tickets").glob("v1.json"))
    assert (
        list(
            (blobs / "requests" / "retain-0d" / DEFAULT_ORG / "triage-support-tickets").rglob(
                "*.json"
            )
        )
        == []
    )


@pytest.fixture
def cli_workflow(tmp_path: Path) -> Path:
    """Import with retention 0 and freeze one benchmark through the CLI."""
    data = tmp_path / "data"
    config = tmp_path / "modelsure.yaml"
    config.write_text("ingest:\n  retention_days: 0\n  body_sample_rate: 1.0\n", encoding="utf-8")
    traffic = tmp_path / "traffic.jsonl"
    import json

    traffic.write_text(
        "\n".join(json.dumps(r) for r in native_batch(make_calls(150))["requests"]),
        encoding="utf-8",
    )
    runner = CliRunner()
    base = ["--config", str(config), "--data-dir", str(data)]
    assert runner.invoke(main, [*base, "import", str(traffic)]).exit_code == 0
    before = list((data / "blobs" / "requests" / "retain-0d").rglob("*.json"))
    assert len(before) == 150
    built = runner.invoke(main, [*base, "bench", "build", "triage-support-tickets"])
    assert built.exit_code == 0, built.output
    remaining = list((data / "blobs" / "requests" / "retain-0d").rglob("*.json"))
    # Only the frozen workload's text is deleted; the other two workloads still have theirs.
    assert len(remaining) == 100
    return data


def test_expired_request_text_is_pruned(store: Store, settings: Settings) -> None:
    store.set_body_retention_days(DEFAULT_ORG, 1)
    _ingest(store, settings)
    workload = store.list_workloads(DEFAULT_ORG)[0]["id"]
    refs = [r["blob_ref"] for r in store.bodied_requests(DEFAULT_ORG, workload)]
    received = utcnow()
    assert store.prune_expired_bodies(now=received + timedelta(hours=12)) == 0
    assert store.prune_expired_bodies(now=received + timedelta(days=2)) == 6
    assert store.count_requests(DEFAULT_ORG) == {"requests": 6, "bodies": 0}
    assert not any(store.blobs.exists(ref) for ref in refs)


def test_history_imported_today_keeps_its_text_for_the_whole_retention(
    store: Store, settings: Settings
) -> None:
    # Logs from a year ago, imported now, with one day of retention.
    store.set_body_retention_days(DEFAULT_ORG, 1)
    old = datetime(2025, 11, 1, 9, 0, tzinfo=UTC)
    records, _ = parse_native(native_batch(make_calls(6, start=old)))
    IngestService(store, settings).ingest(DEFAULT_ORG, "file", "old.jsonl", records)
    assert store.prune_expired_bodies(now=utcnow() + timedelta(hours=12)) == 0
    workload = store.list_workloads(DEFAULT_ORG)[0]["id"]
    kept = store.bodied_requests(DEFAULT_ORG, workload)
    # The original time is kept for analysis.
    assert kept and all(row["ts"].year == 2025 for row in kept)
    assert store.prune_expired_bodies(now=utcnow() + timedelta(days=2)) == 6


def test_text_frozen_into_the_current_benchmark_is_kept_while_it_is_current(
    store: Store, settings: Settings
) -> None:
    store.set_body_retention_days(DEFAULT_ORG, 7)
    records, _ = parse_native(native_batch(make_calls(90)))
    IngestService(store, settings).ingest(DEFAULT_ORG, "file", "t.jsonl", records)
    triage = next(w for w in store.list_workloads(DEFAULT_ORG) if w["task_type"] == "extraction")
    request_benchmark(store, DEFAULT_ORG, triage["id"])
    asyncio.run(Worker(store, settings).run_until_idle())
    frozen = store.list_benchmarks(DEFAULT_ORG, triage["id"])[0]["case_count"]

    later = utcnow() + timedelta(days=8)
    # Every other request loses its text; the benchmark's cases keep theirs.
    assert store.prune_expired_bodies(now=later) == 90 - frozen
    assert len(store.bodied_requests(DEFAULT_ORG, triage["id"])) == frozen
    # Once the benchmark is no longer current, retention applies to them too.
    store.update_workload(DEFAULT_ORG, triage["id"], current_bench_id=None)
    assert store.prune_expired_bodies(now=later) == frozen


# -- S3 ---------------------------------------------------------------------------------------


class _Missing(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.response = {"Error": {"Code": code}}


class StubS3:
    """The four S3 calls ModelSure makes, kept in a dict."""

    def __init__(self) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}

    def put_object(self, *, Bucket: str, Key: str, Body: bytes, **_: Any) -> None:
        self.objects[(Bucket, Key)] = Body

    def get_object(self, *, Bucket: str, Key: str) -> dict[str, Any]:
        if (Bucket, Key) not in self.objects:
            raise _Missing("NoSuchKey")
        return {"Body": io.BytesIO(self.objects[(Bucket, Key)])}

    def head_object(self, *, Bucket: str, Key: str) -> None:
        if (Bucket, Key) not in self.objects:
            raise _Missing("404")

    def delete_object(self, *, Bucket: str, Key: str) -> None:
        self.objects.pop((Bucket, Key), None)


def test_s3_blob_store_with_a_prefix() -> None:
    stub = StubS3()
    blobs = open_blob_store("s3://traffic-bucket/eu/modelsure", client=stub)
    assert isinstance(blobs, S3BlobStore)
    ref = blobs.put("benchmarks/default/w/v1.json", b"{}")
    assert ref == "benchmarks/default/w/v1.json"
    assert ("traffic-bucket", "eu/modelsure/benchmarks/default/w/v1.json") in stub.objects
    assert blobs.get(ref) == b"{}" and blobs.exists(ref)
    blobs.delete(ref)
    blobs.delete(ref)
    assert not blobs.exists(ref)
    with pytest.raises(BlobNotFoundError):
        blobs.get(ref)
    with pytest.raises(ValueError, match="Invalid blob reference"):
        blobs.put("../escape", b"")


def test_store_works_on_s3(tmp_path: Path, settings: Settings) -> None:
    stub = StubS3()
    store = Store(
        create_db_engine(f"sqlite:///{tmp_path / 's3.db'}"),
        open_blob_store("s3://bucket", client=stub),
    )
    upgrade(store.engine)
    store.ensure_org(DEFAULT_ORG, "Default")
    _ingest(store, settings)
    keys = [key for _, key in stub.objects]
    assert len(keys) == 6 and all(k.startswith("requests/retain-30d/default/") for k in keys)
    store.close()


class _NotFound(Exception):
    """Shaped like ``google.api_core.exceptions.NotFound``."""

    code = 404


class StubGCSObject:
    def __init__(self, objects: dict[str, bytes], name: str) -> None:
        self.objects, self.name = objects, name

    def upload_from_string(self, data: bytes, content_type: str) -> None:
        self.objects[self.name] = data

    def download_as_bytes(self) -> bytes:
        if self.name not in self.objects:
            raise _NotFound(self.name)
        return self.objects[self.name]

    def exists(self) -> bool:
        return self.name in self.objects

    def delete(self) -> None:
        if self.objects.pop(self.name, None) is None:
            raise _NotFound(self.name)


class StubGCS:
    """``storage.Client().bucket(name).blob(key)``, kept in a dict per bucket."""

    def __init__(self) -> None:
        self.buckets: dict[str, dict[str, bytes]] = {}

    def bucket(self, name: str) -> Any:
        objects = self.buckets.setdefault(name, {})

        class Bucket:
            def blob(self, key: str) -> StubGCSObject:
                return StubGCSObject(objects, key)

        return Bucket()


def test_gcs_blob_store_with_a_prefix() -> None:
    stub = StubGCS()
    blobs = open_blob_store("gs://traffic-bucket/us/modelsure", client=stub)
    assert isinstance(blobs, GCSBlobStore)
    ref = blobs.put("benchmarks/default/w/v1.json", b"{}")
    assert ref == "benchmarks/default/w/v1.json"
    assert "us/modelsure/benchmarks/default/w/v1.json" in stub.buckets["traffic-bucket"]
    assert blobs.get(ref) == b"{}" and blobs.exists(ref)
    blobs.delete(ref)
    blobs.delete(ref)
    assert not blobs.exists(ref)
    with pytest.raises(BlobNotFoundError):
        blobs.get(ref)


def test_store_works_on_gcs(tmp_path: Path, settings: Settings) -> None:
    stub = StubGCS()
    store = Store(
        create_db_engine(f"sqlite:///{tmp_path / 'gcs.db'}"),
        open_blob_store("gs://bucket", client=stub),
        retention_days=7,
    )
    upgrade(store.engine)
    store.ensure_org(DEFAULT_ORG, "Default")
    _ingest(store, settings)
    keys = list(stub.buckets["bucket"])
    assert len(keys) == 6 and all(k.startswith("requests/retain-7d/default/") for k in keys)
    store.close()


def test_missing_gcs_library_names_the_extra(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(sys.modules, "google.cloud.storage", None)
    monkeypatch.setitem(sys.modules, "google.cloud", None)
    with pytest.raises(ConfigError, match=r"modelsure\[gcs\]"):
        open_blob_store("gs://bucket")


def test_unknown_blob_schemes_are_explained() -> None:
    with pytest.raises(ConfigError, match="s3:// address or a gs:// address"):
        open_blob_store("azure://container")


def test_missing_boto3_names_the_extra(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(sys.modules, "boto3", None)
    with pytest.raises(ConfigError, match=r"modelsure\[s3\]"):
        open_blob_store("s3://bucket")


# -- graceful shutdown -----------------------------------------------------------------------


def _free_port() -> int:
    import socket

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@pytest.mark.parametrize(
    ("command", "mode"), [("ingest", "all"), ("worker", "all"), ("serve", "ingest")]
)
def test_sigterm_stops_cleanly(tmp_path: Path, command: str, mode: str) -> None:
    env = {
        **os.environ,
        "MODELSURE_MODE": mode,
        "MODELSURE_DATA_DIR": str(tmp_path),
        "MODELSURE_FEED": "off",
        "MODELSURE_SERVER__INGEST_PORT": str(_free_port()),
    }
    process = subprocess.Popen(
        [sys.executable, "-m", "modelsure", command],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    assert process.stdout is not None
    started = process.stdout.readline()
    assert started, "the process printed nothing"
    time.sleep(1.0)
    process.send_signal(signal.SIGTERM)
    try:
        code = process.wait(timeout=20)
    except subprocess.TimeoutExpired:
        process.kill()
        raise
    output = process.stdout.read()
    assert code == 0, started + output
    assert "Traceback" not in output
