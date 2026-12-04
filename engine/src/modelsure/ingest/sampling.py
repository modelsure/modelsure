"""Which request bodies are kept.

Metadata (model, tokens, timing) is kept for every request: cost and volume figures stay exact.
Full bodies are kept for a sample, decided in two steps:

1. **Share gate.** ``hash(org, trace) < rate`` keeps at most ``rate`` of traffic (5% by default).
   Hashing the trace, not the call, keeps every step of an agent run together, and the same
   decision can be made at the edge by an SDK without talking to us.
2. **Daily reservoir.** Among the requests that pass the gate, at most
   ``max_bodies_per_workload_per_day`` are kept per workload per UTC day (200 by default), as a
   uniform reservoir sample (Algorithm R). Once the cap is reached a new body replaces a random
   earlier one with probability ``cap / n``, so a burst at 9am cannot crowd out the afternoon.

The functions here are pure; :mod:`modelsure.ingest.service` applies them to the store.
"""

from __future__ import annotations

import hashlib
import json
import math
import random
from dataclasses import dataclass, field
from typing import Any

TRUNCATION_MARK = " …[truncated by ModelSure]"


@dataclass(frozen=True)
class CapturePolicy:
    """An organisation's capture settings, as used at ingest."""

    body_sample_rate: float = 0.05
    max_bodies_per_workload_per_day: int = 200
    max_body_bytes: int = 262_144
    workload_rates: dict[str, float] = field(default_factory=dict)
    paused_workloads: frozenset[str] = frozenset()

    def rate_for(self, workload_id: str) -> float:
        if workload_id in self.paused_workloads:
            return 0.0
        return self.workload_rates.get(workload_id, self.body_sample_rate)


def passes_share_gate(org_id: str, trace_key: str, rate: float) -> bool:
    """Deterministic: the same trace always gets the same answer at the same rate."""
    if rate >= 1:
        return True
    if rate <= 0:
        return False
    digest = hashlib.sha256(f"{org_id}\x1f{trace_key}".encode()).digest()
    return int.from_bytes(digest[:8], "big") / 2**64 < rate


@dataclass(frozen=True)
class ReservoirDecision:
    keep: bool
    evict_one: bool = False


def reservoir_decision(
    eligible_seen: int, kept: int, cap: int, rng: random.Random
) -> ReservoirDecision:
    """Algorithm R for the ``eligible_seen``-th eligible request of the day (1-based).

    ``kept`` is how many bodies are already stored today for this workload.
    """
    if cap <= 0:
        return ReservoirDecision(keep=False)
    if kept < cap:
        return ReservoirDecision(keep=True)
    if rng.random() < cap / eligible_seen:
        return ReservoirDecision(keep=True, evict_one=True)
    return ReservoirDecision(keep=False)


def within_share(kept_after: int, seen: int, rate: float) -> bool:
    """Hard ceiling on the share kept, rounded up so low-volume workloads still keep a few."""
    return rate >= 1 or kept_after <= math.ceil(rate * seen)


def body_size(body: dict[str, Any]) -> int:
    return len(json.dumps(body, ensure_ascii=False).encode("utf-8"))


def truncate_body(body: dict[str, Any], max_bytes: int) -> tuple[dict[str, Any], bool]:
    """Shorten the longest text fields until the body fits. Returns ``(body, truncated)``.

    A truncated body is still useful to read but is never used for a benchmark, because the
    model would be answering a different question.
    """
    if body_size(body) <= max_bytes:
        return body, False
    trimmed = json.loads(json.dumps(body))
    for _ in range(64):
        if body_size(trimmed) <= max_bytes:
            break
        holder, key, text = _longest_string(trimmed)
        if holder is None or len(text) < 64:
            break
        holder[key] = text[: len(text) // 2] + TRUNCATION_MARK
    return trimmed, True


def _longest_string(value: Any) -> tuple[Any, Any, str]:
    best: tuple[Any, Any, str] = (None, None, "")

    def visit(node: Any) -> None:
        nonlocal best
        items = (
            node.items()
            if isinstance(node, dict)
            else enumerate(node)
            if isinstance(node, list)
            else ()
        )
        for key, child in items:
            if isinstance(child, str):
                if len(child) > len(best[2]):
                    best = (node, key, child)
            else:
                visit(child)

    visit(value)
    return best
