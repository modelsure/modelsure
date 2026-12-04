"""The job queue: one claim per job, retries with backoff, stale jobs come back."""

from __future__ import annotations

import asyncio
import threading
import time
from datetime import timedelta

import pytest
from sqlalchemy import update

from modelsure.config import Settings
from modelsure.store import DEFAULT_ORG, Store
from modelsure.store.ids import utcnow
from modelsure.store.schema import jobs
from modelsure.worker import JobQueue, Worker
from modelsure.worker.jobs import HANDLERS


def test_dedup_key_returns_the_active_job(store: Store) -> None:
    queue = JobQueue(store)
    first = queue.enqueue(DEFAULT_ORG, "discover_workloads", {}, dedup_key="k")
    assert queue.enqueue(DEFAULT_ORG, "discover_workloads", {}, dedup_key="k") == first
    job = queue.claim("w1")
    assert job is not None and queue.complete(job.id, "w1", {"ok": True})
    assert queue.enqueue(DEFAULT_ORG, "discover_workloads", {}, dedup_key="k") != first


def test_each_job_is_claimed_exactly_once_under_contention(store: Store) -> None:
    queue = JobQueue(store)
    ids = {queue.enqueue(DEFAULT_ORG, "estimate", {"n": i}) for i in range(40)}
    claimed: list[str] = []
    lock = threading.Lock()

    def work(name: str) -> None:
        while (job := queue.claim(name)) is not None:
            with lock:
                claimed.append(job.id)

    threads = [threading.Thread(target=work, args=(f"w{i}",)) for i in range(6)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(claimed) == sorted(ids)


def test_failures_retry_with_backoff_then_give_up(store: Store) -> None:
    queue = JobQueue(store)
    job_id = queue.enqueue(DEFAULT_ORG, "run", {"run_id": "r"}, max_attempts=2)
    job = queue.claim("w")
    assert job is not None
    assert queue.fail(job, "w", "flaky") == "queued"
    assert queue.claim("w") is None  # backing off
    with store.tx() as conn:
        conn.execute(update(jobs).where(jobs.c.id == job_id).values(run_after=utcnow()))
    job = queue.claim("w")
    assert job is not None and job.attempts == 2
    assert queue.fail(job, "w", "still flaky") == "failed"
    assert (queue.get(job_id) or {})["state"] == "failed"


def test_non_retryable_failures_stop_at_once(store: Store) -> None:
    queue = JobQueue(store)
    queue.enqueue(DEFAULT_ORG, "run", {})
    job = queue.claim("w")
    assert job is not None
    assert queue.fail(job, "w", "bad request", retryable=False) == "failed"


def test_stale_jobs_are_requeued_and_the_old_worker_loses_its_claim(store: Store) -> None:
    queue = JobQueue(store)
    job_id = queue.enqueue(DEFAULT_ORG, "estimate", {})
    job = queue.claim("crashed")
    assert job is not None
    with store.tx() as conn:
        conn.execute(
            update(jobs)
            .where(jobs.c.id == job_id)
            .values(heartbeat_at=utcnow() - timedelta(hours=1))
        )
    assert queue.requeue_stale(60) == 1
    assert not queue.complete(job_id, "crashed")
    again = queue.claim("healthy")
    assert again is not None and again.id == job_id


def test_release_gives_the_attempt_back(store: Store) -> None:
    queue = JobQueue(store)
    queue.enqueue(DEFAULT_ORG, "estimate", {})
    job = queue.claim("w")
    assert job is not None and queue.release(job, "w")
    again = queue.claim("w")
    assert again is not None and again.attempts == 1


def test_jobs_queued_by_a_command_are_only_run_by_that_command(store: Store) -> None:
    queue = JobQueue(store)
    mine = queue.enqueue(DEFAULT_ORG, "estimate", {}, dedup_key="k", owner="cli:a")
    shared = queue.enqueue(DEFAULT_ORG, "estimate", {}, dedup_key="k")
    assert mine != shared  # the same work queued by a command and the server stays separate
    server_job = queue.claim("server")
    assert server_job is not None and server_job.id == shared
    assert queue.claim("server") is None  # never the command's job
    assert queue.claim("other-cli", owner="cli:b") is None
    command_job = queue.claim("cli", owner="cli:a")
    assert command_job is not None and command_job.id == mine


def test_a_command_job_left_running_is_failed_not_handed_to_the_server(store: Store) -> None:
    queue = JobQueue(store)
    job_id = queue.enqueue(DEFAULT_ORG, "estimate", {}, owner="cli:gone")
    assert queue.claim("cli", owner="cli:gone") is not None
    with store.tx() as conn:
        conn.execute(
            update(jobs)
            .where(jobs.c.id == job_id)
            .values(heartbeat_at=utcnow() - timedelta(hours=1))
        )
    queue.requeue_stale(60)
    row = queue.get(job_id) or {}
    assert row["state"] == "failed"
    assert "Run the command again" in row["error"]


def test_shutdown_hands_a_running_job_back_within_the_grace(
    store: Store, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def forever(_context: object, _job: object) -> dict[str, object]:
        await asyncio.sleep(3600)
        return {}

    monkeypatch.setitem(HANDLERS, "estimate", forever)
    grace = settings.model_copy(
        update={"worker": settings.worker.model_copy(update={"shutdown_grace_s": 0.2})}
    )
    queue = JobQueue(store)
    job_id = queue.enqueue(DEFAULT_ORG, "estimate", {})

    async def main() -> float:
        stop = asyncio.Event()
        worker = Worker(store, grace)
        task = asyncio.create_task(worker.run_forever(stop))
        while (queue.get(job_id) or {}).get("state") != "running":
            await asyncio.sleep(0.02)
        started = time.monotonic()
        stop.set()
        await task
        return time.monotonic() - started

    took = asyncio.run(main())
    assert took < 2
    row = queue.get(job_id) or {}
    assert row["state"] == "queued" and row["attempts"] == 0
    assert Settings().worker.shutdown_grace_s <= 8  # inside a 10 s platform stop window
