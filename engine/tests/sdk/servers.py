"""Shared by the SDK tests: fast sender limits and the record of what the ingest server received."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from modelsure.sdk.transport import TransportOptions

FAST = TransportOptions(interval_s=0.05, backoff_s=0.01, max_backoff_s=0.05, timeout_s=2.0)


@dataclass
class Ingest:
    """Records every batch posted to `/ingest/v1/requests`."""

    url: str
    batches: list[dict[str, Any]] = field(default_factory=list)
    headers: list[dict[str, str]] = field(default_factory=list)
    statuses: list[int] = field(default_factory=list)  # Answers to give, in order; then 202.

    @property
    def requests(self) -> list[dict[str, Any]]:
        return [r for batch in self.batches for r in batch["requests"]]
