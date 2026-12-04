"""Decide, inside the app, which requests keep their prompt and answer.

Every request is counted and sent as metadata. Only a share keeps its body, and two limits decide
the share, the smaller winning: at most `rate` of traffic, and at most `daily_cap` bodies per
workload per UTC day. A plain "keep 5%" would let a busy workload store thousands of bodies a day;
a plain "first 200 a day" would only ever keep the morning. So the sampler spreads the cap across
the day: it estimates the workload's daily volume (yesterday's count, or today's pace so far,
whichever is larger) and keeps each request with probability `min(rate, daily_cap / volume)`, with
the cap as a hard stop. A spike raises the estimate and lowers the probability, so spikes do not
raise what is stored.

The decision for a request is a hash of its key (the trace id when there is one), so all spans of
one trace agree. The hash is salted per process, so keys cannot be chosen to force a keep.
"""

from __future__ import annotations

import hashlib
import os
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass

SECONDS_PER_DAY = 86_400
_MIN_ELAPSED = 1 / 24  # Before an hour has passed, project today's pace from one hour.
_MAX_WORKLOADS = 10_000


@dataclass
class _Day:
    day: int
    seen: int = 0
    kept: int = 0
    seen_yesterday: int = 0


class BodySampler:
    """Thread-safe, constant-time body sampling per workload. See the module docstring."""

    def __init__(
        self,
        rate: float,
        daily_cap: int,
        *,
        clock: Callable[[], float] = time.time,
        salt: bytes | None = None,
    ) -> None:
        self.rate = min(max(rate, 0.0), 1.0)
        self.daily_cap = max(daily_cap, 0)
        self._clock = clock
        self._salt = salt if salt is not None else os.urandom(16)
        self._days: dict[str, _Day] = {}
        self._lock = threading.Lock()

    def keep(self, workload: str, key: str) -> bool:
        """Count one request for `workload` and say whether its body is kept."""
        now = self._clock()
        today = int(now // SECONDS_PER_DAY)
        with self._lock:
            state = self._roll(workload, today)
            state.seen += 1
            if self.rate <= 0 or state.kept >= self.daily_cap:
                return False
            elapsed = max((now - today * SECONDS_PER_DAY) / SECONDS_PER_DAY, _MIN_ELAPSED)
            volume = max(state.seen_yesterday, state.seen / elapsed)
            probability = min(self.rate, self.daily_cap / volume)
            if self._unit(key) >= probability:
                return False
            state.kept += 1
            return True

    def _roll(self, workload: str, today: int) -> _Day:
        state = self._days.get(workload)
        if state is not None and state.day == today:
            return state
        yesterday = state.seen if state is not None and state.day == today - 1 else 0
        if state is None and len(self._days) >= _MAX_WORKLOADS:
            # Many distinct workloads usually means a system prompt that changes per request.
            # Forget the oldest; the rate limit still holds for everything.
            self._days.pop(next(iter(self._days)))
        fresh = _Day(day=today, seen_yesterday=yesterday)
        self._days[workload] = fresh
        return fresh

    def _unit(self, key: str) -> float:
        digest = hashlib.blake2b(key.encode(), key=self._salt, digest_size=8).digest()
        return int.from_bytes(digest, "big") / 2**64
