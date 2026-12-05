"""Database tables, written with SQLAlchemy Core so the same schema runs on SQLite and Postgres.

Every row carries ``org_id`` from day one (``default`` when self-hosted), so a self-hosted
database and a Cloud cell share one shape. Request and response text never sits in these
tables: rows point at blobs through ``blob_ref``. That keeps job rows free of prompts, which the
in-VPC worker described in docs/13 §5.3 depends on.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    Column,
    DateTime,
    Dialect,
    Float,
    ForeignKey,
    Index,
    Integer,
    MetaData,
    String,
    Table,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.types import TypeDecorator


class UTCDateTime(TypeDecorator[datetime]):
    """A timestamp that is always timezone-aware UTC in Python, whatever the database returns."""

    impl = DateTime(timezone=True)
    cache_ok = True

    def process_bind_param(self, value: datetime | None, dialect: Dialect) -> datetime | None:
        if value is None:
            return None
        if value.tzinfo is None:
            raise ValueError("Timestamps must be timezone-aware.")
        return value.astimezone(UTC)

    def process_result_value(self, value: datetime | None, dialect: Dialect) -> datetime | None:
        if value is None:
            return None
        return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def _org() -> Column[Any]:
    return Column("org_id", String(64), ForeignKey("orgs.id"), nullable=False, index=True)


def _org_key() -> Column[Any]:
    """``org_id`` as the first half of the primary key, for tables with human-readable ids
    (``support-triage``, ``support-triage-v2``) that two organisations may both use."""
    return Column("org_id", String(64), ForeignKey("orgs.id"), primary_key=True)


metadata = MetaData()

schema_version = Table(
    "schema_version",
    metadata,
    Column("version", Integer, primary_key=True),
    Column("applied_at", UTCDateTime, nullable=False),
)

orgs = Table(
    "orgs",
    metadata,
    Column("id", String(64), primary_key=True),
    Column("name", String(200), nullable=False),
    Column("region", String(32)),
    Column("created_at", UTCDateTime, nullable=False),
)

ingest_keys = Table(
    "ingest_keys",
    metadata,
    Column("id", String(64), primary_key=True),
    _org(),
    Column("name", String(200), nullable=False),
    Column("prefix", String(32), nullable=False),
    Column("key_sha256", String(64), nullable=False, unique=True),
    Column("created_at", UTCDateTime, nullable=False),
    Column("last_used_at", UTCDateTime),
    Column("revoked_at", UTCDateTime),
)

sources = Table(
    "sources",
    metadata,
    Column("id", String(64), primary_key=True),
    _org(),
    Column("kind", String(32), nullable=False),
    Column("name", String(200), nullable=False),
    Column("status", String(16), nullable=False),
    Column("records_ingested", Integer, nullable=False, default=0),
    Column("bodies_captured", Integer, nullable=False, default=0),
    Column("connected_at", UTCDateTime, nullable=False),
    Column("last_seen_at", UTCDateTime, nullable=False),
    UniqueConstraint("org_id", "kind", "name"),
)

workloads = Table(
    "workloads",
    metadata,
    _org_key(),
    Column("id", String(64), primary_key=True),
    Column("fingerprint", String(128), nullable=False),
    Column("name", String(200), nullable=False),
    Column("source_id", String(64)),
    Column("task_type", String(32), nullable=False, default="chat"),
    Column("description", Text, nullable=False, default=""),
    Column("critical", Boolean, nullable=False, default=False),
    Column("baseline_model", String(200)),
    Column("baseline_provider", String(64)),
    Column("streaming", Boolean, nullable=False, default=False),
    Column("request_count", Integer, nullable=False, default=0),
    Column("current_bench_id", String(96)),
    Column("first_seen_at", UTCDateTime, nullable=False),
    Column("last_seen_at", UTCDateTime, nullable=False),
    UniqueConstraint("org_id", "fingerprint"),
)

requests = Table(
    "requests",
    metadata,
    Column("id", String(64), primary_key=True),
    _org(),
    Column("source_id", String(64), ForeignKey("sources.id"), nullable=False),
    Column("workload_id", String(64), nullable=False),
    Column("external_id", String(128)),
    Column("trace_id", String(64)),
    Column("ts", UTCDateTime, nullable=False),
    Column("provider", String(64)),
    Column("model", String(200), nullable=False),
    Column("status", String(16), nullable=False, default="ok"),
    Column("streaming", Boolean, nullable=False, default=False),
    Column("input_tokens", Integer, nullable=False, default=0),
    Column("output_tokens", Integer, nullable=False, default=0),
    Column("cached_tokens", Integer, nullable=False, default=0),
    Column("reasoning_tokens", Integer, nullable=False, default=0),
    Column("first_token_ms", Float),
    Column("total_ms", Float),
    Column("has_tools", Boolean, nullable=False, default=False),
    Column("body_status", String(16), nullable=False),
    Column("blob_ref", String(512)),
    Column("input_hash", String(64)),
    Column("tags", JSON, nullable=False, default=dict),
    # When ModelSure received the request; retention counts from here, never from ``ts`` (an
    # imported log from last year arrives today). Set on every row since schema version 3.
    Column("received_at", UTCDateTime),
    Index("ix_requests_workload_ts", "org_id", "workload_id", "ts"),
    Index("ix_requests_org_external", "org_id", "external_id"),
    UniqueConstraint("org_id", "source_id", "external_id", name="uq_requests_external_id"),
)

capture_counters = Table(
    "capture_counters",
    metadata,
    Column("org_id", String(64), ForeignKey("orgs.id"), primary_key=True),
    Column("workload_id", String(64), primary_key=True),
    Column("day", String(10), primary_key=True),
    Column("seen", Integer, nullable=False, default=0),
    Column("eligible", Integer, nullable=False, default=0),
    Column("kept", Integer, nullable=False, default=0),
)

benchmarks = Table(
    "benchmarks",
    metadata,
    _org_key(),
    Column("id", String(96), primary_key=True),
    Column("workload_id", String(64), nullable=False),
    Column("version", Integer, nullable=False),
    Column("created_at", UTCDateTime, nullable=False),
    Column("case_count", Integer, nullable=False),
    Column("lock_hash", String(64), nullable=False),
    Column("blob_ref", String(512), nullable=False),
    Column("baseline_contender_id", String(96), nullable=False),
    Column("summary", JSON, nullable=False),
    Column("noise_floor", JSON),
    UniqueConstraint("org_id", "workload_id", "version"),
)

cases = Table(
    "cases",
    metadata,
    _org_key(),
    Column("id", String(128), primary_key=True),
    Column("benchmark_id", String(96), nullable=False, index=True),
    Column("idx", Integer, nullable=False),
    Column("stratum", String(64), nullable=False),
    Column("source_request_id", String(64)),
    Column("input_hash", String(64), nullable=False),
)

contenders = Table(
    "contenders",
    metadata,
    _org_key(),
    Column("id", String(160), primary_key=True),
    Column("role", String(16), nullable=False),
    Column("label", String(200), nullable=False),
    Column("model_id", String(200), nullable=False),
    Column("provider", String(64), nullable=False),
    Column("endpoint", String(512), nullable=False),
    Column("settings", JSON, nullable=False),
    Column("input_price_per_m", Float, nullable=False),
    Column("output_price_per_m", Float, nullable=False),
    Column("price_source", String(16), nullable=False),
    Column("created_at", UTCDateTime, nullable=False),
)

runs = Table(
    "runs",
    metadata,
    Column("id", String(64), primary_key=True),
    _org(),
    Column("benchmark_id", String(96), nullable=False),
    Column("contender_id", String(160), nullable=False),
    Column("state", String(16), nullable=False),
    Column("trigger", String(16), nullable=False, default="manual"),
    Column("engine", String(64), nullable=False),
    Column("engine_version", String(32), nullable=False),
    Column("estimate", JSON),
    Column("held_reason", String(32)),
    Column("verdict", String(32)),
    Column("result", JSON),
    Column("outputs_blob_ref", String(512)),
    Column("cost_usd", Float, nullable=False, default=0.0),
    Column("error", Text),
    Column("created_at", UTCDateTime, nullable=False),
    Column("started_at", UTCDateTime),
    Column("finished_at", UTCDateTime),
    Index("ix_runs_bench_contender", "benchmark_id", "contender_id"),
)

case_results = Table(
    "case_results",
    metadata,
    Column("run_id", String(64), ForeignKey("runs.id"), primary_key=True),
    Column("case_id", String(128), primary_key=True),
    Column("idx", Integer, nullable=False),
    Column("outcome", String(16), nullable=False),
    Column("failed_checks", JSON, nullable=False),
    Column("judge", JSON),
    Column("reason", Text, nullable=False),
    Column("input_tokens", Integer, nullable=False),
    Column("output_tokens", Integer, nullable=False),
    Column("reasoning_tokens", Integer, nullable=False),
    Column("first_token_ms", Float),
    Column("total_ms", Float),
    Column("cost_usd", Float, nullable=False),
)

jobs = Table(
    "jobs",
    metadata,
    Column("id", String(64), primary_key=True),
    _org(),
    Column("kind", String(32), nullable=False),
    Column("payload", JSON, nullable=False),
    Column("state", String(16), nullable=False),
    Column("dedup_key", String(200)),
    Column("attempts", Integer, nullable=False, default=0),
    Column("max_attempts", Integer, nullable=False, default=3),
    Column("run_after", UTCDateTime, nullable=False),
    Column("claimed_by", String(128)),
    # Set when a command line run queued the job: only that process runs it, with its settings.
    Column("owner", String(128)),
    Column("heartbeat_at", UTCDateTime),
    Column("progress", JSON),
    Column("result", JSON),
    Column("error", Text),
    Column("created_at", UTCDateTime, nullable=False),
    Column("finished_at", UTCDateTime),
    Index("ix_jobs_claim", "state", "run_after"),
    Index(
        "uq_jobs_active_dedup",
        "dedup_key",
        unique=True,
        sqlite_where=text("state IN ('queued', 'running')"),
        postgresql_where=text("state IN ('queued', 'running')"),
    ),
)

labels = Table(
    "labels",
    metadata,
    Column("id", String(64), primary_key=True),
    _org(),
    Column("benchmark_id", String(96), nullable=False),
    Column("case_id", String(128), nullable=False),
    Column("contender_id", String(160), nullable=False),
    Column("human", String(16), nullable=False),
    Column("judge", String(16), nullable=False),
    Column("reviewer", String(128)),
    Column("criteria", JSON, nullable=False, default=list),
    Column("second_review", Boolean, nullable=False, default=False),
    Column("labelled_at", UTCDateTime, nullable=False),
)

sign_offs = Table(
    "sign_offs",
    metadata,
    Column("id", String(64), primary_key=True),
    _org(),
    Column("snapshot_id", String(64), nullable=False),
    Column("plan_id", String(64)),
    Column("approver", String(128), nullable=False),
    Column("recorded_at", UTCDateTime, nullable=False),
    Column("note", Text, nullable=False),
    Column("moves", JSON, nullable=False),
    Column("diff_format", String(16), nullable=False),
    Column("diff_sha256", String(64), nullable=False),
)

audit_log = Table(
    "audit_log",
    metadata,
    Column("seq", Integer, primary_key=True, autoincrement=True),
    _org(),
    Column("at", UTCDateTime, nullable=False),
    Column("actor", String(128), nullable=False),
    Column("action", String(48), nullable=False),
    Column("summary", Text, nullable=False),
    Column("refs", JSON, nullable=False),
)

settings = Table(
    "settings",
    metadata,
    Column("org_id", String(64), ForeignKey("orgs.id"), primary_key=True),
    Column("key", String(64), primary_key=True),
    Column("value", JSON, nullable=False),
    Column("updated_at", UTCDateTime, nullable=False),
)
