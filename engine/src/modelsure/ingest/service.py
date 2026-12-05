"""Turn normalised records into stored requests: mask, group, sample, write.

Every ingest path (the HTTP endpoints, ``modelsure import``, the SDKs) ends here, so the privacy
and sampling rules are enforced in exactly one place.
"""

from __future__ import annotations

import random
from collections import Counter, defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, time
from typing import Any

from modelsure import own_calls
from modelsure.config import Settings
from modelsure.ingest import grouping, modality
from modelsure.ingest.masking import Masker, build_rules
from modelsure.ingest.record import RequestRecord
from modelsure.ingest.sampling import (
    CapturePolicy,
    passes_share_gate,
    reservoir_decision,
    truncate_body,
    within_share,
)
from modelsure.sdk.scrub import Rule
from modelsure.store import Store
from modelsure.store.blobs import put_json, request_key
from modelsure.store.ids import canonical_json, new_id, sha256_hex, utcnow

CAPTURE_SETTING = "capture"


# Why a request was stored as metadata only. Shown in import summaries and ingest replies.
NO_BODY_SENT = "no prompt and answer were sent"
NOT_TEXT = "not text (image, audio or video)"
FAILED_CALL = "the call failed"
SAMPLED_OUT = "outside the sample share"
DAILY_CAP = "daily cap for the workload reached"
ALREADY_RECEIVED = "already received"


@dataclass
class IngestResult:
    """What happened to one batch.

    ``rejected`` holds one plain sentence per item refused; ``skipped`` counts items left out on
    purpose (not model calls, already received), and ``metadata_only`` counts why stored
    requests did not keep their prompt and answer.
    """

    accepted: int = 0
    duplicates: int = 0
    bodies_kept: int = 0
    secrets_masked: int = 0
    rejected: list[str] = field(default_factory=list)
    workloads: set[str] = field(default_factory=set)
    skipped: Counter[str] = field(default_factory=Counter)
    metadata_only: Counter[str] = field(default_factory=Counter)
    non_text_workloads: set[str] = field(default_factory=set)
    source_format: str | None = None

    def merge(self, other: IngestResult) -> None:
        self.accepted += other.accepted
        self.duplicates += other.duplicates
        self.bodies_kept += other.bodies_kept
        self.secrets_masked += other.secrets_masked
        self.rejected.extend(other.rejected)
        self.workloads |= other.workloads
        self.skipped.update(other.skipped)
        self.metadata_only.update(other.metadata_only)
        self.non_text_workloads |= other.non_text_workloads

    def as_dict(self) -> dict[str, Any]:
        """The reply every ingest route sends (OTLP routes add it beside the OTLP fields)."""
        return {
            "accepted": self.accepted,
            "kept_in_full": self.bodies_kept,
            "skipped": sum(self.skipped.values()),
            "skipped_reasons": dict(self.skipped),
            "metadata_only_reasons": dict(self.metadata_only),
            "duplicates": self.duplicates,
            "bodies_kept": self.bodies_kept,
            "rejected": len(self.rejected),
            "problems": self.rejected[:20],
        }


def mask_record(record: RequestRecord, rules: Sequence[Rule] | None = None) -> int:
    """Mask secrets in place. Returns how many distinct values were replaced."""
    masker = Masker(rules) if rules is not None else Masker()
    if record.messages is not None:
        record.messages = masker.mask(record.messages)
    if record.tools is not None:
        record.tools = masker.mask(record.tools)
    if record.response_content is not None:
        record.response_content = masker.mask_text(record.response_content)
    if record.response_tool_calls is not None:
        record.response_tool_calls = masker.mask(record.response_tool_calls)
    record.params = masker.mask(record.params)
    record.tags = masker.mask(record.tags)
    return masker.masked_count


class IngestService:
    """Stores records for one organisation at a time. Safe to share between requests."""

    def __init__(self, store: Store, settings: Settings, rng: random.Random | None = None) -> None:
        self.store = store
        self.settings = settings
        self._rng = rng or random.SystemRandom()
        self.mask_rules = build_rules(settings.ingest.mask, settings.ingest.mask_patterns)
        self.group_by: tuple[str, ...] = tuple(
            settings.workloads.group_by or grouping.DEFAULT_GROUP_BY
        )

    def capture_policy(self, org_id: str) -> CapturePolicy:
        """Configured defaults, overridden by what the organisation saved in Settings."""
        base = self.settings.ingest
        saved = self.store.get_setting(org_id, CAPTURE_SETTING) or {}
        workloads = saved.get("workloads") or {}
        return CapturePolicy(
            body_sample_rate=float(saved.get("default_sample_rate", base.body_sample_rate)),
            max_bodies_per_workload_per_day=int(
                saved.get("max_bodies_per_workload_per_day", base.max_bodies_per_workload_per_day)
            ),
            max_body_bytes=int(saved.get("max_body_bytes", base.max_body_bytes)),
            workload_rates={
                k: float(v["sample_rate"]) for k, v in workloads.items() if "sample_rate" in v
            },
            paused_workloads=frozenset(k for k, v in workloads.items() if v.get("paused")),
        )

    def ingest(
        self,
        org_id: str,
        source_kind: str,
        source_name: str,
        records: list[RequestRecord],
        *,
        share_gate: bool = True,
    ) -> IngestResult:
        """Store a batch.

        ``share_gate=False`` skips the percentage gate but keeps the daily cap; importers use it
        because a file someone chose to import is already a selection.
        """
        result = IngestResult()
        if not records:
            return result
        # Created on the first request stored, so a re-import of what is already here, or a batch
        # of ModelSure's own test calls, leaves no empty source behind.
        source_id = ""
        policy = self.capture_policy(org_id)
        seen: dict[str, dict[str, Any]] = defaultdict(
            lambda: {"count": 0, "last": None, "model": None, "provider": None, "streaming": False}
        )
        for record in records:
            if record.own_call:
                result.skipped[own_calls.SKIP_REASON] += 1
                continue
            # An imported file may repeat what another file or a live connection already sent:
            # the same id (or, without one, the same content) is the same request.
            if (
                source_kind == "file"
                and record.external_id
                and self.store.has_request(org_id, record.external_id)
            ):
                result.duplicates += 1
                result.skipped[ALREADY_RECEIVED] += 1
                continue
            result.secrets_masked += mask_record(record, self.mask_rules)
            if record.modality == modality.TEXT:
                modality.classify(record)
            if not source_id:
                source_id = self.store.upsert_source(
                    org_id,
                    source_kind,
                    source_name,
                    status="imported" if source_kind == "file" else "connected",
                )
            workload_id = self._workload_for(org_id, source_id, record)
            stored, why_not = self._store_one(
                org_id, source_id, workload_id, record, policy, share_gate
            )
            if not stored:
                result.duplicates += 1
                result.skipped[ALREADY_RECEIVED] += 1
                continue
            result.accepted += 1
            if why_not is None:
                result.bodies_kept += 1
            else:
                result.metadata_only[why_not] += 1
            if record.modality != modality.TEXT:
                result.non_text_workloads.add(workload_id)
            result.workloads.add(workload_id)
            stats = seen[workload_id]
            stats["count"] += 1
            if stats["last"] is None or record.ts >= stats["last"]:
                stats.update(last=record.ts, model=record.model, provider=record.provider)
            stats["streaming"] = stats["streaming"] or record.streaming

        for workload_id, stats in seen.items():
            current = self.store.get_workload(org_id, workload_id) or {}
            last_seen = current.get("last_seen_at")
            newer = last_seen is None or stats["last"] >= last_seen
            self.store.update_workload(
                org_id,
                workload_id,
                request_count=int(current.get("request_count") or 0) + stats["count"],
                streaming=bool(current.get("streaming")) or stats["streaming"],
                **(
                    {
                        "last_seen_at": stats["last"],
                        "baseline_model": stats["model"],
                        "baseline_provider": stats["provider"],
                    }
                    if newer
                    else {}
                ),
            )
        if source_id:
            self.store.count_source_traffic(source_id, result.accepted, result.bodies_kept)
        return result

    def _workload_for(self, org_id: str, source_id: str, record: RequestRecord) -> str:
        key = grouping.fingerprint(record, self.group_by)
        return self.store.ensure_workload(
            org_id,
            key,
            suggested_id=grouping.suggest_name(record, key),
            source_id=source_id,
            task_type=grouping.task_type(record),
            seen_at=record.ts,
        )

    def _store_one(
        self,
        org_id: str,
        source_id: str,
        workload_id: str,
        record: RequestRecord,
        policy: CapturePolicy,
        share_gate: bool,
    ) -> tuple[bool, str | None]:
        """Write one request. Returns ``(stored, why the body was not kept or None)``.

        A body is never kept for a non-text request: replaying its text alone would test the
        models on a different question. A record the SDK already sampled at the edge skips the
        share gate; the daily cap always applies.
        """
        request_id = new_id("req")
        ts = record.ts.astimezone(UTC)
        day = ts.date().isoformat()
        input_hash = (
            sha256_hex(canonical_json([record.messages, record.tools])) if record.messages else None
        )
        row = {
            "id": request_id, "org_id": org_id, "source_id": source_id, "workload_id": workload_id,
            "external_id": record.external_id, "trace_id": record.trace_id, "ts": ts,
            "provider": record.provider, "model": record.model, "status": record.status,
            "streaming": record.streaming, "input_tokens": record.input_tokens,
            "output_tokens": record.output_tokens, "cached_tokens": record.cached_tokens,
            "reasoning_tokens": record.reasoning_tokens, "first_token_ms": record.first_token_ms,
            "total_ms": record.total_ms,
            "has_tools": bool(record.tools or record.response_tool_calls),
            "body_status": "metadata", "blob_ref": None, "input_hash": input_hash,
            "tags": record.tags, "received_at": utcnow(),
        }  # fmt: skip
        evicted_ref: str | None = None
        with self.store.tx() as conn:
            if not self.store.insert_request(conn, row):
                return False, None
            rate = policy.rate_for(workload_id)
            gated = share_gate and not (record.edge_sampled and self.settings.ingest.edge_sampling)
            why_not = (
                NO_BODY_SENT
                if not record.has_body
                else NOT_TEXT
                if record.modality != modality.TEXT
                else FAILED_CALL
                if record.status != "ok"
                else None
            )
            if why_not is None and gated:
                trace = record.trace_id or record.external_id or request_id
                if not passes_share_gate(org_id, trace, rate):
                    why_not = SAMPLED_OUT
            eligible = why_not is None
            counters = self.store.bump_capture_counter(
                conn, org_id, workload_id, day, eligible=eligible
            )
            if why_not is not None:
                return True, why_not
            decision = reservoir_decision(
                counters["eligible"],
                counters["kept"],
                policy.max_bodies_per_workload_per_day,
                self._rng,
            )
            kept_after = counters["kept"] + (0 if decision.evict_one else 1)
            share_ok = not gated or within_share(kept_after, counters["seen"], rate)
            if not decision.keep:
                return True, DAILY_CAP
            if not share_ok:
                return True, SAMPLED_OUT
            if decision.evict_one:
                day_start = datetime.combine(ts.date(), time(), UTC)
                victim = self.store.pick_body_to_evict(
                    conn, org_id, workload_id, day_start, self._rng.randrange(counters["kept"])
                )
                if victim is None:
                    return True, DAILY_CAP
                self.store.drop_body(conn, victim["id"])
                evicted_ref = victim["blob_ref"]
            body, truncated = truncate_body(record.body(), policy.max_body_bytes)
            key = request_key(
                org_id, self.store.body_retention_days(org_id), workload_id, day, request_id
            )
            ref = put_json(self.store.blobs, key, body)
            self.store.set_body(conn, request_id, ref, "truncated" if truncated else "full")
            if not decision.evict_one:
                self.store.add_kept(conn, org_id, workload_id, day, 1)
        if evicted_ref:
            self.store.blobs.delete(evicted_ref)
        return True, None
