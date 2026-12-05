"""Forward-only schema migrations.

A migration is a function that takes a connection inside a transaction. They run in order and
each one records its number in ``schema_version``. There is no downgrade: restore a backup
instead. On Postgres an advisory lock keeps two processes from migrating at once.

Rule for contributors: migration 1 builds the tables as ``schema.py`` defines them in the first
release. Once a release has shipped, change the schema only by appending a migration with
explicit DDL, and update ``schema.py`` to match.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from datetime import UTC, datetime

from sqlalchemy import Connection, Engine, inspect, select, text
from sqlalchemy.exc import IntegrityError, OperationalError

from modelsure.store import schema

Migration = Callable[[Connection], None]

_PG_LOCK_ID = 7_340_201


def _initial_schema(conn: Connection) -> None:
    schema.metadata.create_all(conn)
    _protect_audit_log(conn)


def _protect_audit_log(conn: Connection) -> None:
    """Refuse UPDATE and DELETE on the audit log at the database level, not just by convention."""
    if conn.dialect.name == "sqlite":
        for verb in ("UPDATE", "DELETE"):
            conn.execute(
                text(
                    f"CREATE TRIGGER audit_log_no_{verb.lower()} BEFORE {verb} ON audit_log "
                    "BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END"
                )
            )
    elif conn.dialect.name == "postgresql":
        conn.execute(
            text(
                "CREATE OR REPLACE FUNCTION modelsure_audit_log_append_only() RETURNS trigger "
                "AS $$ BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$ LANGUAGE plpgsql"
            )
        )
        conn.execute(
            text(
                "CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log "
                "FOR EACH ROW EXECUTE FUNCTION modelsure_audit_log_append_only()"
            )
        )


def _job_owner(conn: Connection) -> None:
    """Jobs queued from the command line belong to that process (schema version 2)."""
    if "owner" not in {c["name"] for c in inspect(conn).get_columns("jobs")}:
        conn.execute(text("ALTER TABLE jobs ADD COLUMN owner VARCHAR(128)"))


def _received_at(conn: Connection) -> None:
    """Requests remember when they were received, so retention counts from then, and are found by
    id across sources, so a file imported twice under two names is stored once (version 3).

    Rows stored before this version are treated as received now: their text is kept for a full
    retention period from the upgrade, never deleted early.
    """
    conn.execute(
        text(
            "CREATE INDEX IF NOT EXISTS ix_requests_org_external ON requests (org_id, external_id)"
        )
    )
    if "received_at" not in {c["name"] for c in inspect(conn).get_columns("requests")}:
        kind = "TIMESTAMP WITH TIME ZONE" if conn.dialect.name == "postgresql" else "DATETIME"
        conn.execute(text(f"ALTER TABLE requests ADD COLUMN received_at {kind}"))
    conn.execute(
        schema.requests.update()
        .where(schema.requests.c.received_at.is_(None))
        .values(received_at=datetime.now(UTC))
    )


MIGRATIONS: tuple[Migration, ...] = (_initial_schema, _job_owner, _received_at)
"""Every migration, in order. Position ``i`` is schema version ``i + 1``."""

LATEST_VERSION = len(MIGRATIONS)


def current_version(conn: Connection) -> int:
    """The schema version recorded in the database, or 0 for an empty database."""
    if not inspect(conn).has_table("schema_version"):
        return 0
    found = conn.execute(select(schema.schema_version.c.version)).scalars().all()
    return max(found, default=0)


def upgrade(engine: Engine) -> int:
    """Apply every pending migration and return the resulting version.

    Safe to run repeatedly and from several processes at once. On Postgres an advisory lock lets
    one process migrate while the others wait; on SQLite a process that loses the race retries,
    finds the work done and returns.

    Raises ``RuntimeError`` when the database is newer than this code, which means an older
    ModelSure is pointed at a database a newer one has already upgraded.
    """
    attempts = 1 if engine.dialect.name == "postgresql" else 10
    for attempt in range(1, attempts + 1):
        try:
            return _upgrade_once(engine)
        except (OperationalError, IntegrityError):
            if attempt == attempts:
                raise
            time.sleep(0.1 * attempt)
    raise AssertionError("unreachable")


def _upgrade_once(engine: Engine) -> int:
    with engine.begin() as conn:
        if conn.dialect.name == "postgresql":
            conn.execute(text("SELECT pg_advisory_xact_lock(:id)"), {"id": _PG_LOCK_ID})
        version = current_version(conn)
        if version > LATEST_VERSION:
            raise RuntimeError(
                f"The database is at schema version {version}, but this ModelSure only knows "
                f"up to {LATEST_VERSION}. Upgrade ModelSure before using this database."
            )
        for number, migration in enumerate(MIGRATIONS[version:], start=version + 1):
            migration(conn)
            conn.execute(
                schema.schema_version.insert().values(version=number, applied_at=datetime.now(UTC))
            )
        return LATEST_VERSION
