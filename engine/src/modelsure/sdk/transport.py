"""Send captured calls to ModelSure from a background thread.

The promise to the app: `submit()` never raises and never waits on the network. It appends to a
bounded queue under a lock held for microseconds; when the queue is full the oldest call is dropped,
because a recent call is worth more than an old one. A daemon thread drains the queue in batches,
turns calls into JSON (scrubbing on the way), gzips each batch and posts it with retries and
backoff. At exit, whatever is queued gets a short, bounded chance to go out.

When calls are lost (nothing listening, a refused key, a full queue) the app is told once, with
a WARNING that says what happened and how to fix it; `status()` keeps the latest such sentence.
"""

from __future__ import annotations

import gzip
import json
import logging
import os
import random
import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from .record import Call

log = logging.getLogger("modelsure")


@dataclass(frozen=True)
class TransportOptions:
    """Queue, batch and retry limits. The defaults suit a busy service; tests shrink them."""

    max_queue: int = 10_000
    max_batch: int = 200
    max_batch_bytes: int = 1_000_000
    interval_s: float = 2.0
    timeout_s: float = 10.0
    max_attempts: int = 5
    backoff_s: float = 0.5
    max_backoff_s: float = 30.0


class _Retryable(Exception):
    def __init__(self, sentence: str, wait_s: float | None = None) -> None:
        super().__init__(sentence)
        self.sentence = sentence
        self.wait_s = wait_s


class Transport:
    """Bounded queue plus one sender thread. Safe to use from many threads and across `fork()`."""

    def __init__(
        self,
        url: str,
        api_key: str | None,
        serialize: Callable[[Call], dict[str, Any]],
        options: TransportOptions | None = None,
        user_agent: str = "modelsure-python",
    ) -> None:
        self.url = url
        self.options = options or TransportOptions()
        self._api_key = api_key
        self._serialize = serialize
        self._user_agent = user_agent
        self._reset()

    def _reset(self) -> None:
        self._pid = os.getpid()
        self._queue: deque[Call] = deque()
        self._cond = threading.Condition(threading.Lock())
        self._in_flight = 0
        self._closed = False
        self._thread: threading.Thread | None = None
        self.dropped = 0
        self.sent = 0
        self.last_error: str | None = None
        self._warned = False

    def submit(self, call: Call) -> None:
        """Queue one call. Never raises, never blocks on I/O."""
        try:
            if self._pid != os.getpid():
                self._reset()  # A forked child must not share the parent's queue or thread.
            with self._cond:
                if self._closed:
                    return
                if len(self._queue) >= self.options.max_queue:
                    self._queue.popleft()
                    self.dropped += 1
                    self._problem(
                        f"modelsure: calls are dropped because the queue is full "
                        f"({len(self._queue)} waiting for {self.url}). Check that ModelSure is "
                        "reachable, or raise TransportOptions.max_queue."
                    )
                self._queue.append(call)
                if len(self._queue) >= self.options.max_batch:
                    self._cond.notify()
            if self._thread is None:
                self._start()
        except Exception:
            log.debug("modelsure: could not queue a request", exc_info=True)

    @property
    def queued(self) -> int:
        """Calls waiting to be sent, including a batch on its way."""
        return len(self._queue) + self._in_flight

    def _problem(self, sentence: str) -> None:
        """Remember why calls were lost; say so once per transport, at WARNING."""
        self.last_error = sentence
        if not self._warned:
            self._warned = True
            log.warning("%s", sentence)

    def flush(self, timeout_s: float = 5.0) -> bool:
        """Wait until everything queued so far is sent or given up on. True if all was sent."""
        deadline = time.monotonic() + timeout_s
        dropped_before = self.dropped
        with self._cond:
            self._cond.notify_all()
            while self._queue or self._in_flight:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or self._thread is None or not self._thread.is_alive():
                    return False
                self._cond.wait(min(remaining, 0.05))
                self._cond.notify_all()
        return self.dropped == dropped_before

    def shutdown(self, timeout_s: float = 5.0) -> None:
        """Send what is queued (up to `timeout_s`), then stop the sender thread."""
        self.flush(timeout_s)
        with self._cond:
            self._closed = True
            self._cond.notify_all()
        if self._thread is not None:
            self._thread.join(timeout=0.5)

    def _start(self) -> None:
        with self._cond:
            if self._thread is not None:
                return
            self._thread = threading.Thread(target=self._run, name="modelsure-sender", daemon=True)
        self._thread.start()

    def _run(self) -> None:
        while True:
            with self._cond:
                if not self._queue and not self._closed:
                    self._cond.wait(self.options.interval_s)
                if self._closed and not self._queue:
                    return
                batch = [
                    self._queue.popleft()
                    for _ in range(min(len(self._queue), self.options.max_batch))
                ]
                self._in_flight = len(batch)
            try:
                if batch:
                    self._send_batch(batch)
            except Exception:
                log.debug("modelsure: sender error", exc_info=True)
            finally:
                with self._cond:
                    self._in_flight = 0
                    self._cond.notify_all()

    def _send_batch(self, batch: list[Call]) -> None:
        chunk: list[bytes] = []
        size = 0
        for call in batch:
            try:
                item = json.dumps(
                    self._serialize(call), ensure_ascii=False, separators=(",", ":")
                ).encode()
            except Exception:
                log.debug("modelsure: could not serialise a request", exc_info=True)
                continue
            if chunk and size + len(item) > self.options.max_batch_bytes:
                self._post(chunk)
                chunk, size = [], 0
            chunk.append(item)
            size += len(item) + 1
        if chunk:
            self._post(chunk)

    def _post(self, items: list[bytes]) -> None:
        body = gzip.compress(b'{"requests":[' + b",".join(items) + b"]}", compresslevel=6)
        for attempt in range(self.options.max_attempts):
            try:
                self._post_once(body)
                self.sent += len(items)
                return
            except _Rejected as rejected:
                self._problem(rejected.sentence)
                break
            except _Retryable as retry:
                if self._closed or attempt == self.options.max_attempts - 1:
                    self._problem(retry.sentence)
                    break
                wait = retry.wait_s
                if wait is None:
                    wait = self.options.backoff_s * 2**attempt * (0.5 + random.random())
                time.sleep(min(wait, self.options.max_backoff_s))
        self.dropped += len(items)
        log.debug("modelsure: dropped %d requests that could not be sent", len(items))

    def _post_once(self, body: bytes) -> None:
        import urllib.error
        import urllib.request

        headers = {
            "Content-Type": "application/json",
            "Content-Encoding": "gzip",
            "User-Agent": self._user_agent,
        }
        if self._api_key:
            headers["Authorization"] = f"Bearer {self._api_key}"
        request = urllib.request.Request(self.url, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=self.options.timeout_s) as response:
                response.read()
        except urllib.error.HTTPError as err:
            if err.code in (408, 425, 429) or err.code >= 500:
                raise _Retryable(
                    f"modelsure: {self.url} kept failing (HTTP {err.code}); calls were dropped "
                    "after retrying. Check the ModelSure server's log.",
                    _retry_after(err.headers.get("Retry-After")),
                ) from None
            raise _Rejected(self._refusal(err)) from None
        except TimeoutError:
            raise _Retryable(
                f"modelsure: {self.url} did not answer within {self.options.timeout_s:g} seconds; "
                "calls were dropped after retrying."
            ) from None
        except OSError as err:
            raise _Retryable(
                f"modelsure: nothing is listening at {self.url}. Start ModelSure with "
                "'modelsure serve', or set MODELSURE_ENDPOINT to where it runs. Calls are dropped "
                "until it is reachable."
            ) from err

    def _refusal(self, err: Any) -> str:
        if err.code in (401, 403):
            return (
                f"modelsure: {self.url} refused the connection key (HTTP {err.code}). Set "
                "MODELSURE_API_KEY to a key from 'modelsure keys create' (not needed on the "
                "machine ModelSure runs on)."
            )
        if err.code == 413:
            return (
                f"modelsure: {self.url} refused a batch as too large (HTTP 413). Lower "
                "TransportOptions.max_batch_bytes or max_body_bytes in modelsure.init()."
            )
        try:
            detail = json.loads(err.read() or b"{}").get("error") or ""
        except (ValueError, AttributeError, OSError):
            detail = ""
        return f"modelsure: {self.url} rejected a batch (HTTP {err.code}): {detail or err.reason}."


class _Rejected(Exception):
    """The server refused a batch for good (bad key, bad request). Not retried."""

    def __init__(self, sentence: str) -> None:
        super().__init__(sentence)
        self.sentence = sentence


def _retry_after(value: str | None) -> float | None:
    try:
        return max(float(value), 0.0) if value else None
    except ValueError:
        return None
