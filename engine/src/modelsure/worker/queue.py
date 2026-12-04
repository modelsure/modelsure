"""A job queue in the database, so no extra service is needed to run ModelSure.

Claiming is one ``UPDATE … WHERE id = (SELECT … LIMIT 1) RETURNING`` statement. On Postgres the
inner select adds ``FOR UPDATE SKIP LOCKED``, so any number of workers can claim in parallel
without waiting on each other. SQLite has no row locks, but it serialises writers, and the
statement only succeeds while the row is still ``queued``, so two workers can never claim the
same job there either.

A job whose worker stops sending heartbeats (it crashed, or the machine went away) is put back
in the queue by :meth:`JobQueue.requeue_stale`. Handlers must therefore be idempotent: running
one twice must leave the same result as running it once.

A job can have an ``owner``: the command-line process that queued it. Only a worker with that
owner claims it, so a server sharing the database never runs a command's job with the server's
own (possibly different) settings.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import and_, insert, select, update
from sqlalchemy.exc import IntegrityError

from modelsure.store import Row, Store
from modelsure.store.ids import new_id, utcnow
from modelsure.store.schema import jobs

KINDS = ("discover_workloads", "freeze_benchmark", "estimate", "run")
RETRY_BASE_S = 5.0


@dataclass(frozen=True)
class Job:
    id: str
    org_id: str
    kind: str
    payload: dict[str, Any]
    attempts: int
    max_attempts: int

    @staticmethod
    def from_row(row: Row) -> Job:
        return Job(
            id=row["id"],
            org_id=row["org_id"],
            kind=row["kind"],
            payload=dict(row["payload"] or {}),
            attempts=int(row["attempts"]),
            max_attempts=int(row["max_attempts"]),
        )


class JobQueue:
    """Enqueue, claim and settle jobs. One instance can be shared by every task in a process."""

    def __init__(self, store: Store) -> None:
        self.store = store

    def enqueue(
        self,
        org_id: str,
        kind: str,
        payload: dict[str, Any],
        *,
        dedup_key: str | None = None,
        max_attempts: int = 3,
        run_after: datetime | None = None,
        owner: str | None = None,
    ) -> str:
        """Add a job and return its id.

        With ``dedup_key``, a job that is already queued or running under the same key is
        returned instead of adding a second one, so pressing "run" twice does not run twice.
        Payloads carry ids and settings only, never request text. An ``owner`` keeps the job
        for the worker with the same owner (see the module docstring); owned jobs are never
        merged with another process's job.
        """
        if kind not in KINDS:
            raise ValueError(f"Unknown job kind '{kind}'.")
        now = utcnow()
        job_id = new_id("job")
        if owner is not None and dedup_key is not None:
            dedup_key = f"{dedup_key}:{owner}"
        row = {
            "id": job_id, "org_id": org_id, "kind": kind, "payload": payload, "state": "queued",
            "dedup_key": dedup_key, "attempts": 0, "max_attempts": max_attempts,
            "run_after": run_after or now, "created_at": now, "owner": owner,
        }  # fmt: skip
        with self.store.tx() as conn:
            try:
                with conn.begin_nested():
                    conn.execute(insert(jobs).values(**row))
            except IntegrityError:
                existing = conn.execute(
                    select(jobs.c.id).where(
                        jobs.c.dedup_key == dedup_key, jobs.c.state.in_(["queued", "running"])
                    )
                ).scalar()
                if existing is None:
                    raise
                return str(existing)
        return job_id

    def claim(
        self, worker_id: str, kinds: tuple[str, ...] = KINDS, *, owner: str | None = None
    ) -> Job | None:
        """Take the oldest job that is due, or return ``None`` when there is nothing to do.

        Without ``owner`` only jobs nobody owns are taken; with it, only that owner's jobs.
        """
        now = utcnow()
        mine = jobs.c.owner.is_(None) if owner is None else jobs.c.owner == owner
        candidate = (
            select(jobs.c.id)
            .where(jobs.c.state == "queued", jobs.c.run_after <= now, jobs.c.kind.in_(kinds), mine)
            .order_by(jobs.c.created_at, jobs.c.id)
            .limit(1)
            .with_for_update(skip_locked=True)
            .scalar_subquery()
        )
        with self.store.tx() as conn:
            row = conn.execute(
                update(jobs)
                .where(jobs.c.id == candidate, jobs.c.state == "queued")
                .values(
                    state="running",
                    claimed_by=worker_id,
                    heartbeat_at=now,
                    attempts=jobs.c.attempts + 1,
                )
                .returning(*jobs.c)
            ).first()
        return Job.from_row(dict(row._mapping)) if row is not None else None

    def _settle(self, job_id: str, worker_id: str, **values: Any) -> bool:
        """Update a job this worker still owns. ``False`` means the claim was lost."""
        with self.store.tx() as conn:
            result = conn.execute(
                update(jobs)
                .where(
                    jobs.c.id == job_id, jobs.c.claimed_by == worker_id, jobs.c.state == "running"
                )
                .values(**values)
            )
            return result.rowcount > 0

    def heartbeat(
        self, job_id: str, worker_id: str, progress: dict[str, Any] | None = None
    ) -> bool:
        values: dict[str, Any] = {"heartbeat_at": utcnow()}
        if progress is not None:
            values["progress"] = progress
        return self._settle(job_id, worker_id, **values)

    def complete(self, job_id: str, worker_id: str, result: dict[str, Any] | None = None) -> bool:
        return self._settle(job_id, worker_id, state="done", result=result, finished_at=utcnow())

    def hold(self, job_id: str, worker_id: str, reason: str) -> bool:
        """Park a job that cannot run yet (for example, the testing budget is used up)."""
        return self._settle(job_id, worker_id, state="held", error=reason, finished_at=utcnow())

    def fail(self, job: Job, worker_id: str, error: str, *, retryable: bool = True) -> str:
        """Record a failure. Retries with exponential backoff while attempts remain."""
        if retryable and job.attempts < job.max_attempts:
            delay = timedelta(seconds=RETRY_BASE_S * 2 ** (job.attempts - 1))
            self._settle(
                job.id, worker_id, state="queued", error=error, claimed_by=None,
                run_after=utcnow() + delay,
            )  # fmt: skip
            return "queued"
        self._settle(job.id, worker_id, state="failed", error=error, finished_at=utcnow())
        return "failed"

    def release(self, job: Job, worker_id: str) -> bool:
        """Give a job back untouched (used on shutdown); the attempt does not count."""
        return self._settle(
            job.id, worker_id, state="queued", claimed_by=None, attempts=max(job.attempts - 1, 0)
        )

    def requeue_stale(self, timeout_s: float) -> int:
        """Put back jobs whose worker went silent for ``timeout_s`` seconds.

        A command-line job whose command has gone away is failed rather than handed to a server:
        it was queued with that command's settings, which the server may not share.
        """
        cutoff = utcnow() - timedelta(seconds=timeout_s)
        stale = and_(jobs.c.state == "running", jobs.c.heartbeat_at < cutoff)
        with self.store.tx() as conn:
            orphaned = conn.execute(
                update(jobs)
                .where(stale, jobs.c.owner.is_not(None))
                .values(
                    state="failed",
                    error="The command that started this job stopped before it finished. "
                    "Run the command again.",
                    finished_at=utcnow(),
                )
            ).rowcount
            retry = conn.execute(
                update(jobs)
                .where(stale, jobs.c.attempts < jobs.c.max_attempts)
                .values(state="queued", claimed_by=None, error="The worker stopped responding.")
            ).rowcount
            gave_up = conn.execute(
                update(jobs)
                .where(stale)
                .values(
                    state="failed",
                    error="The worker stopped responding too many times.",
                    finished_at=utcnow(),
                )
            ).rowcount
        return int(orphaned + retry + gave_up)

    def get(self, job_id: str) -> Row | None:
        with self.store.tx() as conn:
            found = conn.execute(select(jobs).where(jobs.c.id == job_id)).first()
        return dict(found._mapping) if found is not None else None

    def latest(self, dedup_key: str) -> Row | None:
        """The newest job enqueued under ``dedup_key``, whatever its state (for progress)."""
        with self.store.tx() as conn:
            found = conn.execute(
                select(jobs)
                .where(jobs.c.dedup_key == dedup_key)
                .order_by(jobs.c.created_at.desc())
                .limit(1)
            ).first()
        return dict(found._mapping) if found is not None else None

    def pending(self, owner: str | None = None) -> int:
        """Jobs queued and due now, for ``owner`` (or nobody's)."""
        mine = jobs.c.owner.is_(None) if owner is None else jobs.c.owner == owner
        with self.store.tx() as conn:
            return len(
                conn.execute(
                    select(jobs.c.id).where(
                        jobs.c.state == "queued", jobs.c.run_after <= utcnow(), mine
                    )
                ).all()
            )

    def queued_for(self, owner: str) -> list[Row]:
        """``owner``'s jobs still waiting to run, due or not (a retry waits a few seconds)."""
        with self.store.tx() as conn:
            rows = conn.execute(
                select(jobs).where(jobs.c.state == "queued", jobs.c.owner == owner)
            ).all()
        return [dict(r._mapping) for r in rows]
