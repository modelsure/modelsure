"""The worker: claims jobs and runs them, a few at a time, until told to stop.

Stopping is graceful. On SIGTERM or SIGINT the worker stops claiming, gives running jobs
``shutdown_grace_s`` to finish, then hands any still running back to the queue so another worker
picks them up from the start. Nothing is half-written: handlers commit their results in one go.
The default grace (8 s) fits inside the 10 s a container platform such as Cloud Run allows.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import signal
import socket
import threading
from dataclasses import dataclass, field
from typing import Any

from modelsure.config import Settings
from modelsure.eval import Engine, load_engine
from modelsure.providers import PriceCatalogue
from modelsure.store import Store
from modelsure.store.ids import utcnow
from modelsure.worker.jobs import HANDLERS, JobContext, JobError
from modelsure.worker.queue import Job, JobQueue

log = logging.getLogger("modelsure.worker")
HEARTBEAT_S = 15.0
PRUNE_INTERVAL_S = 3600.0  # how often expired request text is deleted


@dataclass
class Worker:
    """Runs jobs: :meth:`run_until_idle` in-process, :meth:`run_forever` as a service."""

    store: Store
    settings: Settings
    engine: Engine | None = None
    catalogue: PriceCatalogue | None = None
    concurrency: int | None = None
    worker_id: str = field(default_factory=lambda: f"{socket.gethostname()}:{os.getpid()}")
    client_options: dict[str, Any] = field(default_factory=dict)
    #: Run only the jobs this owner queued (a command-line process), not the shared queue.
    owner: str | None = None

    def __post_init__(self) -> None:
        self.queue = JobQueue(self.store)
        self.engine = self.engine or load_engine(self.settings.engine)
        self.catalogue = self.catalogue or PriceCatalogue.for_settings(self.settings)
        self._slots = self.concurrency or self.settings.worker.concurrency

    def _context(self, job: Job) -> JobContext:
        assert self.engine is not None
        assert self.catalogue is not None

        def progress(values: dict[str, Any]) -> None:
            self.queue.heartbeat(job.id, self.worker_id, values)

        return JobContext(
            store=self.store,
            settings=self.settings,
            engine=self.engine,
            catalogue=self.catalogue,
            progress=progress,
            client_options=self.client_options,
        )

    async def execute(self, job: Job) -> str:
        """Run one claimed job to an end state and return it (done, held, queued or failed)."""
        handler = HANDLERS[job.kind]
        beat = asyncio.create_task(self._heartbeat(job))
        try:
            result = await handler(self._context(job), job)
        except JobError as error:
            state = self.queue.fail(job, self.worker_id, str(error), retryable=error.retryable)
            log.warning("job %s (%s) %s: %s", job.id, job.kind, state, error)
            return state
        except asyncio.CancelledError:
            # Stopped mid-way (shutdown grace over): hand the job back so the next worker starts
            # it again from the beginning. A run's results are written in one go at the end, so
            # nothing half-done is left behind; only its state is put back.
            self.queue.release(job, self.worker_id)
            if job.kind == "run" and job.payload.get("run_id"):
                with contextlib.suppress(Exception):
                    self.store.update_run(job.org_id, job.payload["run_id"], state="queued")
            raise
        except Exception as error:
            log.exception("job %s (%s) crashed", job.id, job.kind)
            return self.queue.fail(job, self.worker_id, f"Unexpected error: {error}")
        finally:
            beat.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await beat
        if result.get("held"):
            self.queue.hold(job.id, self.worker_id, str(result.get("message", "held")))
            return "held"
        self.queue.complete(job.id, self.worker_id, result)
        return "done"

    async def _heartbeat(self, job: Job) -> None:
        while True:
            await asyncio.sleep(HEARTBEAT_S)
            await asyncio.to_thread(self.queue.heartbeat, job.id, self.worker_id)

    async def run_until_idle(self) -> int:
        """Run jobs until none are due. Returns how many ran. Used by the CLI and tests.

        With an ``owner``, a job of that owner waiting to be retried is waited for, so the command
        that queued it sees it through to the end.
        """
        ran = 0
        while True:
            jobs = []
            for _ in range(self._slots):
                job = await asyncio.to_thread(self.queue.claim, self.worker_id, owner=self.owner)
                if job is None:
                    break
                jobs.append(job)
            if not jobs:
                if self.owner is None:
                    return ran
                waiting = await asyncio.to_thread(self.queue.queued_for, self.owner)
                if not waiting:
                    return ran
                due = min(row["run_after"] for row in waiting)
                delay = (due - utcnow()).total_seconds()
                await asyncio.sleep(min(max(delay, 0.05), 60.0))
                continue
            await asyncio.gather(*(self.execute(job) for job in jobs))
            ran += len(jobs)

    async def run_forever(self, stop: asyncio.Event) -> None:
        """Claim and run jobs until ``stop`` is set, then shut down gracefully."""
        running: set[asyncio.Task[str]] = set()
        poll = self.settings.worker.poll_interval_s
        last_sweep = 0.0
        last_prune = -PRUNE_INTERVAL_S
        loop = asyncio.get_running_loop()
        log.info("worker %s started with %d slots", self.worker_id, self._slots)
        while not stop.is_set():
            if loop.time() - last_sweep > self.settings.worker.heartbeat_timeout_s / 2:
                await asyncio.to_thread(
                    self.queue.requeue_stale, self.settings.worker.heartbeat_timeout_s
                )
                last_sweep = loop.time()
            if loop.time() - last_prune > PRUNE_INTERVAL_S:
                last_prune = loop.time()
                try:
                    pruned = await asyncio.to_thread(self.store.prune_expired_bodies)
                except Exception:
                    log.exception("could not delete expired request text; will retry")
                else:
                    if pruned:
                        log.info("deleted %d expired request bodies", pruned)
            job = None
            if len(running) < self._slots:
                job = await asyncio.to_thread(self.queue.claim, self.worker_id)
            if job is not None:
                task = asyncio.create_task(self.execute(job))
                running.add(task)
                task.add_done_callback(running.discard)
                continue
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(stop.wait(), timeout=poll)
        if running:
            log.info(
                "waiting up to %.0fs for %d running jobs",
                self.settings.worker.shutdown_grace_s,
                len(running),
            )
            _, pending = await asyncio.wait(running, timeout=self.settings.worker.shutdown_grace_s)
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
        log.info("worker %s stopped", self.worker_id)


def run_worker(settings: Settings, store: Store | None = None) -> None:
    """Run a worker in the foreground until SIGINT or SIGTERM (``MODELSURE_MODE=worker``)."""
    active = store or Store.open(settings)

    async def main() -> None:
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            with contextlib.suppress(NotImplementedError):
                loop.add_signal_handler(sig, stop.set)
        await Worker(active, settings).run_forever(stop)

    try:
        asyncio.run(main())
    finally:
        if store is None:
            active.close()


class WorkerHandle:
    """A worker running on a background thread, as started by :func:`start_in_background`."""

    def __init__(self, store: Store, settings: Settings) -> None:
        self._worker = Worker(store, settings)
        self._loop = asyncio.new_event_loop()
        self._stop = asyncio.Event()
        self._thread = threading.Thread(target=self._main, name="modelsure-worker", daemon=True)

    def _main(self) -> None:
        asyncio.set_event_loop(self._loop)
        self._loop.run_until_complete(self._worker.run_forever(self._stop))
        self._loop.close()

    def start(self) -> WorkerHandle:
        self._thread.start()
        return self

    def stop(self, timeout: float | None = None) -> None:
        """Ask the worker to finish and wait for its thread (graceful, like SIGTERM)."""
        if self._thread.is_alive():
            self._loop.call_soon_threadsafe(self._stop.set)
            self._thread.join(timeout)


def start_in_background(settings: Settings, store: Store) -> WorkerHandle:
    """Run a worker beside the API in the same process (``MODELSURE_MODE=all``)."""
    return WorkerHandle(store, settings).start()
