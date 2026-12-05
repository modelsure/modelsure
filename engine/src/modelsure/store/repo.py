"""The repository: every read and write the rest of ModelSure makes against the database.

Methods take an ``org_id`` first and never see another organisation's rows. Rows come back as
plain dicts keyed by column name; :mod:`modelsure.contract` turns them into the shapes in
``fixtures/types.ts``.
"""

from __future__ import annotations

import secrets
import string
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from sqlalchemy import (
    Connection,
    Engine,
    Integer,
    and_,
    cast,
    create_engine,
    event,
    func,
    insert,
    select,
    true,
    update,
)
from sqlalchemy.exc import IntegrityError

from modelsure.config import Settings
from modelsure.store import schema as t
from modelsure.store.blobs import (
    RETENTION_STEPS,
    BlobStore,
    benchmark_key,
    get_json,
    open_blob_store,
    put_json,
    run_key,
    snap_retention,
)
from modelsure.store.ids import new_id, sha256_hex, utcnow
from modelsure.store.migrations import upgrade

Row = dict[str, Any]
DEFAULT_ORG = "default"
INGEST_KEY_PREFIX = "msk_ing_"
_BASE62 = string.digits + string.ascii_letters
_KEY_TOUCH_INTERVAL = timedelta(minutes=1)


def _rows(result: Any) -> list[Row]:
    return [dict(r._mapping) for r in result]


def _row(result: Any) -> Row | None:
    found = result.first()
    return dict(found._mapping) if found is not None else None


def create_db_engine(url: str) -> Engine:
    """An engine tuned for each backend: WAL and a busy timeout on SQLite, pooling on Postgres."""
    if url.startswith("sqlite"):
        if url.startswith("sqlite:///") and not url.startswith("sqlite:///:memory:"):
            Path(url.removeprefix("sqlite:///")).expanduser().parent.mkdir(
                parents=True, exist_ok=True
            )
        engine = create_engine(url, connect_args={"timeout": 30, "check_same_thread": False})

        @event.listens_for(engine, "connect")
        def _pragmas(dbapi_conn: Any, _: Any) -> None:
            # Let SQLAlchemy, not the sqlite3 module, decide when transactions start, so DDL and
            # savepoints are transactional (the SQLAlchemy "pysqlite" recipe).
            dbapi_conn.isolation_level = None
            cursor = dbapi_conn.cursor()
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.execute("PRAGMA busy_timeout=30000")
            cursor.close()

        @event.listens_for(engine, "begin")
        def _begin(conn: Connection) -> None:
            conn.exec_driver_sql("BEGIN")

        return engine
    return create_engine(postgres_url(url), pool_pre_ping=True, pool_size=10, max_overflow=10)


def postgres_url(url: str) -> str:
    """Use the psycopg driver for ``postgres://`` and ``postgresql://`` URLs, query kept as given.

    ``postgresql://user:pass@host/db?sslmode=require`` becomes
    ``postgresql+psycopg://user:pass@host/db?sslmode=require``; an explicit driver is left alone.
    """
    for prefix in ("postgres://", "postgresql://"):
        if url.startswith(prefix):
            return "postgresql+psycopg://" + url.removeprefix(prefix)
    return url


class Store:
    """Database plus blob store. Open one per process with :meth:`open` and share it."""

    def __init__(self, engine: Engine, blobs: BlobStore, retention_days: int = 30) -> None:
        self.engine = engine
        self.blobs = blobs
        self.retention_days = retention_days

    @classmethod
    def open(cls, settings: Settings) -> Store:
        """Connect, apply pending migrations and make sure the default organisation exists."""
        settings.data_dir.mkdir(parents=True, exist_ok=True)
        store = cls(
            create_db_engine(settings.resolved_database_url),
            open_blob_store(settings.resolved_blob_url),
            retention_days=settings.ingest.retention_days,
        )
        upgrade(store.engine)
        store.ensure_org(DEFAULT_ORG, "Default organisation", region=settings.region)
        return store

    def close(self) -> None:
        self.engine.dispose()

    @contextmanager
    def tx(self) -> Iterator[Connection]:
        """One transaction. Everything inside commits together or not at all."""
        with self.engine.begin() as conn:
            yield conn

    # ---- organisations and keys ---------------------------------------------------------

    def ensure_org(self, org_id: str, name: str, region: str | None = None) -> Row:
        with self.tx() as conn:
            found = _row(conn.execute(select(t.orgs).where(t.orgs.c.id == org_id)))
            if found:
                return found
            values = {"id": org_id, "name": name, "region": region, "created_at": utcnow()}
            try:
                with conn.begin_nested():
                    conn.execute(insert(t.orgs).values(**values))
            except IntegrityError:
                pass
            return values

    def get_org(self, org_id: str) -> Row | None:
        with self.tx() as conn:
            return _row(conn.execute(select(t.orgs).where(t.orgs.c.id == org_id)))

    def create_ingest_key(self, org_id: str, name: str) -> tuple[str, Row]:
        """Create a key. The plain key is returned once and only its SHA-256 is stored."""
        plain = INGEST_KEY_PREFIX + "".join(secrets.choice(_BASE62) for _ in range(32))
        row = {
            "id": new_id("key"),
            "org_id": org_id,
            "name": name,
            "prefix": plain[:12],
            "key_sha256": sha256_hex(plain),
            "created_at": utcnow(),
        }
        with self.tx() as conn:
            conn.execute(insert(t.ingest_keys).values(**row))
        return plain, row

    def resolve_ingest_key(self, plain: str) -> str | None:
        """The organisation a key belongs to, or ``None`` if it is unknown or revoked."""
        digest = sha256_hex(plain)
        with self.tx() as conn:
            found = _row(
                conn.execute(
                    select(t.ingest_keys).where(
                        t.ingest_keys.c.key_sha256 == digest, t.ingest_keys.c.revoked_at.is_(None)
                    )
                )
            )
            if found is None:
                return None
            now = utcnow()
            last = found["last_used_at"]
            if last is None or now - last > _KEY_TOUCH_INTERVAL:
                conn.execute(
                    update(t.ingest_keys)
                    .where(t.ingest_keys.c.id == found["id"])
                    .values(last_used_at=now)
                )
            return str(found["org_id"])

    def list_ingest_keys(self, org_id: str) -> list[Row]:
        cols = [c for c in t.ingest_keys.c if c.name != "key_sha256"]
        with self.tx() as conn:
            return _rows(
                conn.execute(
                    select(*cols)
                    .where(t.ingest_keys.c.org_id == org_id)
                    .order_by(t.ingest_keys.c.created_at)
                )
            )

    def revoke_ingest_key(self, org_id: str, key_id: str) -> bool:
        with self.tx() as conn:
            result = conn.execute(
                update(t.ingest_keys)
                .where(
                    t.ingest_keys.c.org_id == org_id,
                    t.ingest_keys.c.id == key_id,
                    t.ingest_keys.c.revoked_at.is_(None),
                )
                .values(revoked_at=utcnow())
            )
            return result.rowcount > 0

    # ---- sources ------------------------------------------------------------------------

    def upsert_source(self, org_id: str, kind: str, name: str, *, status: str = "connected") -> str:
        """The id of the source ``(kind, name)``, created on first use."""
        with self.tx() as conn:
            query = select(t.sources.c.id).where(
                t.sources.c.org_id == org_id, t.sources.c.kind == kind, t.sources.c.name == name
            )
            found = conn.execute(query).scalar()
            if found:
                return str(found)
            now = utcnow()
            source_id = new_id("src")
            try:
                with conn.begin_nested():
                    conn.execute(
                        insert(t.sources).values(
                            id=source_id,
                            org_id=org_id,
                            kind=kind,
                            name=name,
                            status=status,
                            records_ingested=0,
                            bodies_captured=0,
                            connected_at=now,
                            last_seen_at=now,
                        )
                    )
            except IntegrityError:
                return str(conn.execute(query).scalar_one())
            return source_id

    def count_source_traffic(self, source_id: str, records: int, bodies: int) -> None:
        with self.tx() as conn:
            conn.execute(
                update(t.sources)
                .where(t.sources.c.id == source_id)
                .values(
                    records_ingested=t.sources.c.records_ingested + records,
                    bodies_captured=t.sources.c.bodies_captured + bodies,
                    last_seen_at=utcnow(),
                )
            )

    def list_sources(self, org_id: str) -> list[Row]:
        with self.tx() as conn:
            return _rows(
                conn.execute(
                    select(t.sources)
                    .where(t.sources.c.org_id == org_id)
                    .order_by(t.sources.c.connected_at)
                )
            )

    # ---- workloads ----------------------------------------------------------------------

    def ensure_workload(
        self,
        org_id: str,
        fingerprint: str,
        *,
        suggested_id: str,
        source_id: str,
        task_type: str,
        seen_at: datetime,
    ) -> str:
        """The id of the workload with this fingerprint, created on first sight.

        A new workload takes ``suggested_id``, or ``suggested_id-2`` and so on when another
        workload already uses it.
        """
        with self.tx() as conn:
            query = select(t.workloads.c.id).where(
                t.workloads.c.org_id == org_id, t.workloads.c.fingerprint == fingerprint
            )
            found = conn.execute(query).scalar()
            if found:
                return str(found)
            taken = set(
                conn.execute(
                    select(t.workloads.c.id).where(
                        t.workloads.c.org_id == org_id, t.workloads.c.id.like(f"{suggested_id}%")
                    )
                ).scalars()
            )
            workload_id, n = suggested_id, 1
            while workload_id in taken:
                n += 1
                workload_id = f"{suggested_id}-{n}"
            try:
                with conn.begin_nested():
                    conn.execute(
                        insert(t.workloads).values(
                            org_id=org_id,
                            id=workload_id,
                            fingerprint=fingerprint,
                            name=workload_id,
                            source_id=source_id,
                            task_type=task_type,
                            description="",
                            critical=False,
                            streaming=False,
                            request_count=0,
                            first_seen_at=seen_at,
                            last_seen_at=seen_at,
                        )
                    )
            except IntegrityError:
                return str(conn.execute(query).scalar_one())
            return workload_id

    def list_workloads(self, org_id: str) -> list[Row]:
        with self.tx() as conn:
            return _rows(
                conn.execute(
                    select(t.workloads)
                    .where(t.workloads.c.org_id == org_id)
                    .order_by(t.workloads.c.request_count.desc(), t.workloads.c.id)
                )
            )

    def workload_model_groups(self, org_id: str) -> dict[str, set[str]]:
        """The LiteLLM model names (``model_group``) each workload's traffic called."""
        group = t.requests.c.tags["model_group"].as_string()
        with self.tx() as conn:
            rows = conn.execute(
                select(t.requests.c.workload_id, group)
                .where(t.requests.c.org_id == org_id, group.is_not(None))
                .distinct()
            ).all()
        out: dict[str, set[str]] = {}
        for workload_id, name in rows:
            if name:
                out.setdefault(str(workload_id), set()).add(str(name))
        return out

    def get_workload(self, org_id: str, workload_id: str) -> Row | None:
        with self.tx() as conn:
            return _row(
                conn.execute(
                    select(t.workloads).where(
                        t.workloads.c.org_id == org_id, t.workloads.c.id == workload_id
                    )
                )
            )

    def update_workload(self, org_id: str, workload_id: str, **values: Any) -> None:
        """Change name, description, critical, task_type and the other editable fields."""
        allowed = {
            "name", "description", "critical", "task_type", "baseline_model", "baseline_provider",
            "streaming", "request_count", "current_bench_id", "last_seen_at",
        }  # fmt: skip
        unknown = set(values) - allowed
        if unknown:
            raise ValueError(f"Cannot update workload fields: {', '.join(sorted(unknown))}")
        with self.tx() as conn:
            conn.execute(
                update(t.workloads)
                .where(t.workloads.c.org_id == org_id, t.workloads.c.id == workload_id)
                .values(**values)
            )

    def workload_traffic(self, org_id: str, workload_id: str) -> Row:
        """Counts, tokens and the most used model for one workload, from request metadata."""
        r = t.requests.c
        scope = and_(r.org_id == org_id, r.workload_id == workload_id)
        with self.tx() as conn:
            totals = conn.execute(
                select(
                    func.count().label("requests"),
                    func.coalesce(func.sum(r.input_tokens), 0).label("input_tokens"),
                    func.coalesce(func.sum(r.output_tokens), 0).label("output_tokens"),
                    func.coalesce(func.sum(cast(r.streaming, Integer)), 0).label("streamed"),
                    func.coalesce(func.sum(cast(r.has_tools, Integer)), 0).label("with_tools"),
                    func.min(r.ts).label("first_ts"),
                    func.max(r.ts).label("last_ts"),
                ).where(scope)
            ).one()
            bodies = conn.execute(
                select(func.count()).where(scope, r.body_status == "full")
            ).scalar_one()
            top = conn.execute(
                select(r.model, r.provider, func.count().label("n"))
                .where(scope)
                .group_by(r.model, r.provider)
                .order_by(func.count().desc())
                .limit(1)
            ).first()
        result = dict(totals._mapping)
        result["bodies"] = bodies
        result["model"] = top.model if top else None
        result["provider"] = top.provider if top else None
        return result

    def merge_workload(self, org_id: str, source_id: str, into_id: str) -> int:
        """Move every request of workload ``source_id`` into ``into_id``; returns how many.

        The emptied workload is removed when no benchmark was built from it, so its history
        stays readable if one was.
        """
        w, r = t.workloads.c, t.requests.c
        with self.tx() as conn:
            moved = conn.execute(
                update(t.requests)
                .where(r.org_id == org_id, r.workload_id == source_id)
                .values(workload_id=into_id)
            ).rowcount
            built = conn.execute(
                select(func.count()).where(
                    t.benchmarks.c.org_id == org_id, t.benchmarks.c.workload_id == source_id
                )
            ).scalar_one()
            if not built:
                conn.execute(
                    t.capture_counters.delete().where(
                        t.capture_counters.c.org_id == org_id,
                        t.capture_counters.c.workload_id == source_id,
                    )
                )
                conn.execute(t.workloads.delete().where(w.org_id == org_id, w.id == source_id))
        return int(moved)

    def purge_workload(self, org_id: str, workload_id: str) -> Row:
        """Delete a workload and everything made from it: requests and their text, benchmarks,
        runs, labels and the files they point at. The audit log is kept (it holds no request
        text). Returns counts of what was deleted.
        """
        bench_ids = [b["id"] for b in self.list_benchmarks(org_id, workload_id)]
        return self._purge(org_id, [workload_id], bench_ids, whole_org=False)

    def purge_org(self, org_id: str) -> Row:
        """Delete every request, workload, benchmark, run, label, decision, key, source and
        setting of an organisation, with their files. The organisation itself and its audit log
        stay, so the deletion is on record.
        """
        workload_ids = [w["id"] for w in self.list_workloads(org_id)]
        bench_ids = [b["id"] for b in self.list_benchmarks(org_id)]
        return self._purge(org_id, workload_ids, bench_ids, whole_org=True)

    def _purge(
        self, org_id: str, workload_ids: list[str], bench_ids: list[str], *, whole_org: bool
    ) -> Row:
        r, b, runs = t.requests.c, t.benchmarks.c, t.runs.c
        with self.tx() as conn:
            run_rows = _rows(
                conn.execute(
                    select(runs.id, runs.outputs_blob_ref).where(
                        runs.org_id == org_id, runs.benchmark_id.in_(bench_ids)
                    )
                )
            )
            run_ids = [row["id"] for row in run_rows]
            in_scope = r.workload_id.in_(workload_ids) if not whole_org else true()
            request_refs = list(
                conn.execute(
                    select(r.blob_ref).where(r.org_id == org_id, in_scope, r.blob_ref.is_not(None))
                ).scalars()
            )
            bench_refs = list(
                conn.execute(
                    select(b.blob_ref).where(b.org_id == org_id, b.id.in_(bench_ids))
                ).scalars()
            )
            counts = {
                "requests": conn.execute(
                    t.requests.delete().where(r.org_id == org_id, in_scope)
                ).rowcount,
                "runs": len(run_ids),
                "benchmarks": len(bench_ids),
                "workloads": len(workload_ids),
            }
            conn.execute(t.case_results.delete().where(t.case_results.c.run_id.in_(run_ids)))
            conn.execute(t.runs.delete().where(runs.id.in_(run_ids)))
            conn.execute(
                t.labels.delete().where(
                    t.labels.c.org_id == org_id, t.labels.c.benchmark_id.in_(bench_ids)
                )
            )
            conn.execute(
                t.cases.delete().where(
                    t.cases.c.org_id == org_id, t.cases.c.benchmark_id.in_(bench_ids)
                )
            )
            conn.execute(t.benchmarks.delete().where(b.org_id == org_id, b.id.in_(bench_ids)))
            conn.execute(
                t.capture_counters.delete().where(
                    t.capture_counters.c.org_id == org_id,
                    t.capture_counters.c.workload_id.in_(workload_ids),
                )
            )
            conn.execute(
                t.workloads.delete().where(
                    t.workloads.c.org_id == org_id, t.workloads.c.id.in_(workload_ids)
                )
            )
            if whole_org:
                for table in (t.jobs, t.sign_offs, t.contenders, t.settings, t.ingest_keys):
                    conn.execute(table.delete().where(table.c.org_id == org_id))
                conn.execute(t.sources.delete().where(t.sources.c.org_id == org_id))
        # Rows first, files second: a crash in between leaves orphaned files, never a row
        # pointing at nothing.
        for ref in [*request_refs, *bench_refs, *(row["outputs_blob_ref"] for row in run_rows)]:
            if ref:
                self.blobs.delete(ref)
        return counts

    # ---- requests and bodies ------------------------------------------------------------

    def insert_request(self, conn: Connection, row: Row) -> bool:
        """Insert request metadata inside the caller's transaction.

        Returns ``False`` when a request with the same external id was already stored for
        this source, which makes retried deliveries harmless.
        """
        try:
            with conn.begin_nested():
                conn.execute(insert(t.requests).values(**row))
        except IntegrityError:
            return False
        return True

    def has_request(self, org_id: str, external_id: str) -> bool:
        """Whether any source of the organisation already sent a request with this id."""
        r = t.requests.c
        with self.tx() as conn:
            found = conn.execute(
                select(r.id).where(r.org_id == org_id, r.external_id == external_id).limit(1)
            ).first()
        return found is not None

    def bump_capture_counter(
        self, conn: Connection, org_id: str, workload_id: str, day: str, *, eligible: bool
    ) -> Row:
        """Count one request for today's capture decision and return the updated counters."""
        c = t.capture_counters.c
        key = and_(c.org_id == org_id, c.workload_id == workload_id, c.day == day)
        increment = {"seen": c.seen + 1}
        if eligible:
            increment["eligible"] = c.eligible + 1
        if conn.execute(update(t.capture_counters).where(key).values(**increment)).rowcount == 0:
            try:
                with conn.begin_nested():
                    conn.execute(
                        insert(t.capture_counters).values(
                            org_id=org_id,
                            workload_id=workload_id,
                            day=day,
                            seen=1,
                            eligible=1 if eligible else 0,
                            kept=0,
                        )
                    )
            except IntegrityError:
                conn.execute(update(t.capture_counters).where(key).values(**increment))
        return dict(conn.execute(select(t.capture_counters).where(key)).one()._mapping)

    def add_kept(
        self, conn: Connection, org_id: str, workload_id: str, day: str, delta: int
    ) -> None:
        c = t.capture_counters.c
        conn.execute(
            update(t.capture_counters)
            .where(c.org_id == org_id, c.workload_id == workload_id, c.day == day)
            .values(kept=c.kept + delta)
        )

    def pick_body_to_evict(
        self, conn: Connection, org_id: str, workload_id: str, start: datetime, index: int
    ) -> Row | None:
        """The ``index``-th request with a kept body for this workload since ``start``."""
        r = t.requests.c
        return _row(
            conn.execute(
                select(r.id, r.blob_ref)
                .where(
                    r.org_id == org_id,
                    r.workload_id == workload_id,
                    r.ts >= start,
                    r.ts < start + timedelta(days=1),
                    r.body_status.in_(["full", "truncated"]),
                )
                .order_by(r.id)
                .offset(index)
                .limit(1)
            )
        )

    def set_body(self, conn: Connection, request_id: str, ref: str, status: str) -> None:
        conn.execute(
            update(t.requests)
            .where(t.requests.c.id == request_id)
            .values(blob_ref=ref, body_status=status)
        )

    def drop_body(self, conn: Connection, request_id: str) -> None:
        conn.execute(
            update(t.requests)
            .where(t.requests.c.id == request_id)
            .values(body_status="metadata", blob_ref=None)
        )

    # -- retention ------------------------------------------------------------------------

    def body_retention_days(self, org_id: str) -> int:
        """How long this organisation keeps request text, snapped up to a storage tier.

        The organisation's ``retention_days`` setting wins over the deployment default. ``0``
        means request text is deleted as soon as a benchmark has been frozen from it.
        """
        configured = self.get_setting(org_id, "retention_days")
        days = self.retention_days if configured is None else int(configured)
        return snap_retention(days)

    def set_body_retention_days(self, org_id: str, days: int) -> int:
        """Change how long request text is kept. Applies to text stored from now on."""
        snapped = snap_retention(days)
        self.put_setting(org_id, "retention_days", snapped)
        return snapped

    def _delete_bodies(self, where: Any, limit: int) -> int:
        r = t.requests.c
        with self.tx() as conn:
            rows = _rows(conn.execute(select(r.id, r.blob_ref).where(where).limit(limit)))
            if rows:
                conn.execute(
                    update(t.requests)
                    .where(r.id.in_([row["id"] for row in rows]))
                    .values(body_status="metadata", blob_ref=None)
                )
        # Rows first, blobs second: a crash in between leaves an orphaned file, never a row
        # pointing at nothing.
        for row in rows:
            self.blobs.delete(row["blob_ref"])
        return len(rows)

    def drop_unretained_bodies(self, org_id: str, workload_id: str) -> int:
        """Delete request text kept only until a benchmark was frozen (retention 0)."""
        r = t.requests.c
        where = and_(
            r.org_id == org_id,
            r.workload_id == workload_id,
            r.blob_ref.like("requests/retain-0d/%"),
        )
        total = 0
        while removed := self._delete_bodies(where, 500):
            total += removed
        return total

    def prune_expired_bodies(self, now: datetime | None = None, batch: int = 500) -> int:
        """Delete request text kept longer than the retention it was stored under, in every org.

        Retention counts from when ModelSure received the request, not from the request's own
        time, so history imported today keeps its text for the whole period. Text of requests
        frozen into a workload's current benchmark is kept while that benchmark is current.

        Object stores can do this themselves with lifecycle rules on ``requests/retain-<n>d/``
        (an object's age is also counted from when it was written); this does the same for a
        local folder and is harmless where lifecycle rules exist.
        """
        now = now or utcnow()
        r = t.requests.c
        in_current_bench = select(t.cases.c.source_request_id).where(
            t.cases.c.benchmark_id.in_(
                select(t.workloads.c.current_bench_id).where(
                    t.workloads.c.current_bench_id.is_not(None)
                )
            ),
            t.cases.c.source_request_id.is_not(None),
        )
        total = 0
        for days in RETENTION_STEPS:
            if days == 0:
                continue
            where = and_(
                r.blob_ref.like(f"requests/retain-{days}d/%"),
                r.received_at < now - timedelta(days=days),
                r.id.not_in(in_current_bench),
            )
            while removed := self._delete_bodies(where, batch):
                total += removed
        return total

    def bodied_requests(self, org_id: str, workload_id: str, limit: int = 20_000) -> list[Row]:
        """Requests of a workload whose full body was kept, newest first."""
        r = t.requests.c
        with self.tx() as conn:
            return _rows(
                conn.execute(
                    select(t.requests)
                    .where(
                        r.org_id == org_id,
                        r.workload_id == workload_id,
                        r.body_status == "full",
                        r.status == "ok",
                    )
                    .order_by(r.ts.desc())
                    .limit(limit)
                )
            )

    def request_body(self, row: Row) -> Row:
        return dict(get_json(self.blobs, row["blob_ref"]))

    def count_requests(self, org_id: str) -> Row:
        r = t.requests.c
        with self.tx() as conn:
            total = conn.execute(select(func.count()).where(r.org_id == org_id)).scalar_one()
            bodies = conn.execute(
                select(func.count()).where(r.org_id == org_id, r.body_status == "full")
            ).scalar_one()
        return {"requests": total, "bodies": bodies}

    # ---- settings -----------------------------------------------------------------------

    def get_setting(self, org_id: str, key: str) -> Any | None:
        with self.tx() as conn:
            return conn.execute(
                select(t.settings.c.value).where(
                    t.settings.c.org_id == org_id, t.settings.c.key == key
                )
            ).scalar()

    def put_setting(self, org_id: str, key: str, value: Any) -> None:
        with self.tx() as conn:
            where = and_(t.settings.c.org_id == org_id, t.settings.c.key == key)
            now = utcnow()
            if conn.execute(
                update(t.settings).where(where).values(value=value, updated_at=now)
            ).rowcount:
                return
            conn.execute(
                insert(t.settings).values(org_id=org_id, key=key, value=value, updated_at=now)
            )

    # ---- benchmarks ---------------------------------------------------------------------

    def next_bench_version(self, org_id: str, workload_id: str) -> int:
        b = t.benchmarks.c
        with self.tx() as conn:
            latest = conn.execute(
                select(func.max(b.version)).where(b.org_id == org_id, b.workload_id == workload_id)
            ).scalar()
        return int(latest or 0) + 1

    def save_benchmark(self, org_id: str, bench: Row, cases: Sequence[Row], content: Any) -> None:
        """Write a frozen benchmark: the content blob first, then the rows that point at it."""
        ref = put_json(
            self.blobs, benchmark_key(org_id, bench["workload_id"], bench["version"]), content
        )
        with self.tx() as conn:
            conn.execute(insert(t.benchmarks).values(org_id=org_id, blob_ref=ref, **bench))
            if cases:
                conn.execute(
                    insert(t.cases),
                    [{"org_id": org_id, "benchmark_id": bench["id"], **c} for c in cases],
                )
            conn.execute(
                update(t.workloads)
                .where(t.workloads.c.org_id == org_id, t.workloads.c.id == bench["workload_id"])
                .values(current_bench_id=bench["id"])
            )

    def get_benchmark(self, org_id: str, bench_id: str) -> Row | None:
        with self.tx() as conn:
            return _row(
                conn.execute(
                    select(t.benchmarks).where(
                        t.benchmarks.c.org_id == org_id, t.benchmarks.c.id == bench_id
                    )
                )
            )

    def benchmark_content(self, row: Row) -> Any:
        return get_json(self.blobs, row["blob_ref"])

    def list_benchmarks(self, org_id: str, workload_id: str | None = None) -> list[Row]:
        b = t.benchmarks.c
        query = select(t.benchmarks).where(b.org_id == org_id)
        if workload_id:
            query = query.where(b.workload_id == workload_id)
        with self.tx() as conn:
            return _rows(conn.execute(query.order_by(b.workload_id, b.version)))

    def set_noise_floor(self, org_id: str, bench_id: str, noise_floor: Row) -> None:
        """Attach the noise floor. It is a sidecar: it never changes the benchmark's hash."""
        with self.tx() as conn:
            conn.execute(
                update(t.benchmarks)
                .where(t.benchmarks.c.org_id == org_id, t.benchmarks.c.id == bench_id)
                .values(noise_floor=noise_floor)
            )

    # ---- contenders ---------------------------------------------------------------------

    def upsert_contender(self, org_id: str, contender: Row) -> Row:
        """Create or replace a contender. Its id names model, endpoint and settings."""
        c = t.contenders.c
        values = {"org_id": org_id, "created_at": utcnow(), **contender}
        with self.tx() as conn:
            where = and_(c.org_id == org_id, c.id == contender["id"])
            changes = {k: v for k, v in values.items() if k not in ("org_id", "id", "created_at")}
            if not conn.execute(update(t.contenders).where(where).values(**changes)).rowcount:
                conn.execute(insert(t.contenders).values(**values))
            return dict(conn.execute(select(t.contenders).where(where)).one()._mapping)

    def get_contender(self, org_id: str, contender_id: str) -> Row | None:
        with self.tx() as conn:
            return _row(
                conn.execute(
                    select(t.contenders).where(
                        t.contenders.c.org_id == org_id, t.contenders.c.id == contender_id
                    )
                )
            )

    def list_contenders(self, org_id: str) -> list[Row]:
        with self.tx() as conn:
            return _rows(
                conn.execute(
                    select(t.contenders)
                    .where(t.contenders.c.org_id == org_id)
                    .order_by(t.contenders.c.role, t.contenders.c.id)
                )
            )

    # ---- runs ---------------------------------------------------------------------------

    def create_run(
        self,
        org_id: str,
        bench_id: str,
        contender_id: str,
        *,
        engine: str,
        engine_version: str,
        trigger: str = "manual",
    ) -> str:
        run_id = new_id("run")
        with self.tx() as conn:
            conn.execute(
                insert(t.runs).values(
                    id=run_id,
                    org_id=org_id,
                    benchmark_id=bench_id,
                    contender_id=contender_id,
                    state="queued",
                    trigger=trigger,
                    engine=engine,
                    engine_version=engine_version,
                    cost_usd=0.0,
                    created_at=utcnow(),
                )
            )
        return run_id

    def get_run(self, org_id: str, run_id: str) -> Row | None:
        with self.tx() as conn:
            return _row(
                conn.execute(select(t.runs).where(t.runs.c.org_id == org_id, t.runs.c.id == run_id))
            )

    def update_run(self, org_id: str, run_id: str, **values: Any) -> None:
        with self.tx() as conn:
            conn.execute(
                update(t.runs)
                .where(t.runs.c.org_id == org_id, t.runs.c.id == run_id)
                .values(**values)
            )

    def finish_run(
        self, org_id: str, run_id: str, result: Row, case_rows: Sequence[Row], outputs: Any
    ) -> None:
        """Store a finished run: outputs as a blob, per-case rows and the summary, atomically."""
        ref = put_json(self.blobs, run_key(org_id, run_id), outputs)
        with self.tx() as conn:
            conn.execute(t.case_results.delete().where(t.case_results.c.run_id == run_id))
            if case_rows:
                conn.execute(insert(t.case_results), [{"run_id": run_id, **c} for c in case_rows])
            conn.execute(
                update(t.runs)
                .where(t.runs.c.org_id == org_id, t.runs.c.id == run_id)
                .values(
                    state="done",
                    result=result,
                    verdict=result.get("verdict"),
                    cost_usd=float(result.get("run_cost_usd") or 0.0),
                    outputs_blob_ref=ref,
                    finished_at=utcnow(),
                    error=None,
                    held_reason=None,
                )
            )

    def list_runs(
        self, org_id: str, *, bench_id: str | None = None, states: Sequence[str] | None = None
    ) -> list[Row]:
        r = t.runs.c
        query = select(t.runs).where(r.org_id == org_id)
        if bench_id:
            query = query.where(r.benchmark_id == bench_id)
        if states:
            query = query.where(r.state.in_(list(states)))
        with self.tx() as conn:
            return _rows(conn.execute(query.order_by(r.created_at)))

    def latest_results(self, org_id: str) -> list[Row]:
        """The newest finished run for each benchmark and contender pair."""
        latest: dict[tuple[str, str], Row] = {}
        for run in self.list_runs(org_id, states=["done"]):
            latest[(run["benchmark_id"], run["contender_id"])] = run
        return list(latest.values())

    def case_results(self, run_id: str) -> list[Row]:
        with self.tx() as conn:
            return _rows(
                conn.execute(
                    select(t.case_results)
                    .where(t.case_results.c.run_id == run_id)
                    .order_by(t.case_results.c.idx)
                )
            )

    def run_outputs(self, run: Row) -> Any:
        return (
            get_json(self.blobs, run["outputs_blob_ref"]) if run.get("outputs_blob_ref") else None
        )

    def testing_spend(self, org_id: str, month_start: datetime) -> Row:
        """Money spent on finished runs this month, and committed to runs still going."""
        r = t.runs.c
        with self.tx() as conn:
            spent = conn.execute(
                select(func.coalesce(func.sum(r.cost_usd), 0.0)).where(
                    r.org_id == org_id, r.state == "done", r.started_at >= month_start
                )
            ).scalar_one()
            running = _rows(
                conn.execute(select(r.estimate).where(r.org_id == org_id, r.state == "running"))
            )
        committed = sum(float((row["estimate"] or {}).get("usd", 0.0)) for row in running)
        return {"spent_usd": float(spent), "committed_usd": committed}

    # ---- labels and sign-offs -----------------------------------------------------------

    def add_label(self, org_id: str, label: Row) -> Row:
        row = {
            "id": new_id("lbl"),
            "org_id": org_id,
            "labelled_at": utcnow(),
            "criteria": [],
            **label,
        }
        with self.tx() as conn:
            conn.execute(insert(t.labels).values(**row))
        return row

    def list_labels(self, org_id: str, bench_id: str | None = None) -> list[Row]:
        query = select(t.labels).where(t.labels.c.org_id == org_id)
        if bench_id:
            query = query.where(t.labels.c.benchmark_id == bench_id)
        with self.tx() as conn:
            return _rows(conn.execute(query.order_by(t.labels.c.labelled_at)))

    def delete_label(self, org_id: str, label_id: str) -> bool:
        """Remove one label (a reviewer's undo). Returns whether it existed."""
        with self.tx() as conn:
            result = conn.execute(
                t.labels.delete().where(t.labels.c.org_id == org_id, t.labels.c.id == label_id)
            )
            return result.rowcount > 0

    def record_sign_off(self, org_id: str, sign_off: Row) -> Row:
        row = {"id": new_id("so"), "org_id": org_id, "recorded_at": utcnow(), **sign_off}
        with self.tx() as conn:
            conn.execute(insert(t.sign_offs).values(**row))
        return row

    def list_sign_offs(self, org_id: str) -> list[Row]:
        with self.tx() as conn:
            return _rows(
                conn.execute(
                    select(t.sign_offs)
                    .where(t.sign_offs.c.org_id == org_id)
                    .order_by(t.sign_offs.c.recorded_at)
                )
            )

    # ---- audit log ----------------------------------------------------------------------

    def audit(
        self,
        org_id: str,
        action: str,
        summary: str,
        *,
        actor: str = "modelsure",
        refs: Sequence[str] = (),
        conn: Connection | None = None,
    ) -> None:
        """Append one entry. Actions use the ``ActivityEntry['action']`` names in types.ts."""
        values = {
            "org_id": org_id,
            "at": datetime.now(UTC),
            "actor": actor,
            "action": action,
            "summary": summary,
            "refs": list(refs),
        }
        if conn is not None:
            conn.execute(insert(t.audit_log).values(**values))
            return
        with self.tx() as own:
            own.execute(insert(t.audit_log).values(**values))

    def list_audit(self, org_id: str, limit: int = 200) -> list[Row]:
        """The newest ``limit`` entries, returned oldest first like ``Scenario.activity``."""
        a = t.audit_log.c
        with self.tx() as conn:
            rows = _rows(
                conn.execute(
                    select(t.audit_log)
                    .where(a.org_id == org_id)
                    .order_by(a.seq.desc())
                    .limit(limit)
                )
            )
        return list(reversed(rows))
