"""The job queue: one claim per job, retries with backoff, stale jobs come back."""

from __future__ import annotations

import threading
from datetime import timedelta

from sqlalchemy import update

from modelsure.store import DEFAULT_ORG, Store
from modelsure.store.ids import utcnow
from modelsure.store.schema import jobs
from modelsure.worker import JobQueue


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
