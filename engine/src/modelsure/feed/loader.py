"""Fetch, verify and cache the model feed, falling back to the copy bundled with this release.

Order of preference: a cached copy younger than `max_age`; a fresh download; the cached copy; the
bundled copy. Every copy is checked against the Ed25519 public key shipped in this package, so a
mirror or a cache can be trusted exactly as much as the original. Failures never raise: the caller
always gets a usable feed, with `Feed.notice` saying in one line what happened.
"""

from __future__ import annotations

import base64
import datetime as dt
import json
import logging
import os
import time
from collections.abc import Mapping
from importlib import resources
from pathlib import Path

import httpx
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import load_pem_public_key

from modelsure import __version__
from modelsure.feed.model import Feed, FeedFormatError

FEED_URL = "https://modelsure.dev/feed/v1/models.json"
DEFAULT_TIMEOUT = 3.0
DEFAULT_MAX_AGE = dt.timedelta(hours=6)

log = logging.getLogger(__name__)


class FeedError(Exception):
    """The bundled feed itself is unusable: the package is damaged. Reinstall modelsure."""


def load_feed(
    offline: bool = False,
    *,
    url: str = FEED_URL,
    data_dir: Path | None = None,
    timeout: float = DEFAULT_TIMEOUT,
    max_age: dt.timedelta = DEFAULT_MAX_AGE,
    client: httpx.Client | None = None,
    environ: Mapping[str, str] | None = None,
) -> Feed:
    """The newest trustworthy model feed available.

    `offline=True`, or `MODELSURE_FEED=off` in the environment, uses the bundled copy and makes
    no network call. `data_dir` defaults to `$MODELSURE_DATA_DIR` or `~/.modelsure`; the cache
    lives in its `feed/` folder. `client` lets tests and callers supply their own httpx client.
    """
    environ = os.environ if environ is None else environ
    bundled = load_bundled()
    if offline or environ.get("MODELSURE_FEED", "").strip().lower() in {"off", "false", "0", "no"}:
        return _with(
            bundled, notice=f"Using the model feed bundled with this version ({bundled.as_of})."
        )

    cache_dir = _data_dir(data_dir, environ) / "feed"
    cached, cache_age = _read_cache(cache_dir)
    if cached is not None and cache_age is not None and cache_age < max_age:
        return cached

    try:
        body, sig = _download(url, timeout, client)
    except httpx.HTTPError as exc:
        reason = f"could not reach {url} ({_short(exc)})"
    else:
        try:
            feed = Feed.from_json(json.loads(body), origin="network")
        except (ValueError, FeedFormatError) as exc:
            reason = f"{url} did not return a model feed ({exc})"
        else:
            if verify(body, sig, public_key()):
                _write_cache(cache_dir, body, sig)
                return feed
            reason = f"the feed from {url} failed its signature check and was not used"
            log.warning("model feed signature check failed for %s", url)

    fallback = max((f for f in (cached, bundled) if f is not None), key=lambda f: f.as_of)
    return _with(fallback, notice=f"Model feed: {reason}; using the copy from {fallback.as_of}.")


def load_bundled() -> Feed:
    """The feed shipped inside this package, verified. Raises FeedError if it is damaged."""
    data = resources.files("modelsure.feed") / "data"
    body = (data / "models.json").read_bytes()
    sig = (data / "models.json.sig").read_bytes()
    if not verify(body, sig, public_key()):
        raise FeedError("the bundled model feed failed its signature check; reinstall modelsure")
    return Feed.from_json(json.loads(body), origin="bundled")


def public_key() -> Ed25519PublicKey:
    """The feed signing key pinned in this package."""
    pem = (resources.files("modelsure.feed") / "data" / "feed-public.pem").read_bytes()
    key = load_pem_public_key(pem)
    if not isinstance(key, Ed25519PublicKey):
        raise FeedError("the pinned feed key is not an Ed25519 key; reinstall modelsure")
    return key


def verify(body: bytes, sig: bytes, key: Ed25519PublicKey) -> bool:
    """True when `sig` (base64, as in models.json.sig) is `key`'s signature of exactly `body`."""
    try:
        key.verify(base64.b64decode(sig.strip(), validate=True), body)
    except (InvalidSignature, ValueError):
        return False
    return True


def _download(url: str, timeout: float, client: httpx.Client | None) -> tuple[bytes, bytes]:
    headers = {"User-Agent": f"modelsure/{__version__}"}
    own = client is None
    http = client or httpx.Client(timeout=timeout, follow_redirects=True)
    try:
        body = http.get(url, headers=headers, timeout=timeout)
        body.raise_for_status()
        sig = http.get(f"{url}.sig", headers=headers, timeout=timeout)
        sig.raise_for_status()
        return body.content, sig.content
    finally:
        if own:
            http.close()


def _read_cache(cache_dir: Path) -> tuple[Feed | None, dt.timedelta | None]:
    body_path, sig_path = cache_dir / "models.json", cache_dir / "models.json.sig"
    try:
        body, sig = body_path.read_bytes(), sig_path.read_bytes()
        age = dt.timedelta(seconds=max(0.0, time.time() - body_path.stat().st_mtime))
    except OSError:
        return None, None
    if not verify(body, sig, public_key()):
        log.warning("ignoring cached model feed in %s: signature check failed", cache_dir)
        return None, None
    try:
        return Feed.from_json(json.loads(body), origin="cache"), age
    except (ValueError, FeedFormatError):
        return None, None


def _write_cache(cache_dir: Path, body: bytes, sig: bytes) -> None:
    """Best effort: a read-only home folder must not stop the audit."""
    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
        for name, data in (("models.json.sig", sig), ("models.json", body)):
            tmp = cache_dir / f".{name}.tmp"
            tmp.write_bytes(data)
            tmp.replace(cache_dir / name)
    except OSError as exc:
        log.info("could not cache the model feed in %s: %s", cache_dir, exc)


def _data_dir(explicit: Path | None, environ: Mapping[str, str]) -> Path:
    if explicit is not None:
        return explicit.expanduser()
    return Path(environ.get("MODELSURE_DATA_DIR", "~/.modelsure")).expanduser()


def _with(feed: Feed, *, notice: str) -> Feed:
    return Feed(
        as_of=feed.as_of, models=feed.models, events=feed.events, origin=feed.origin, notice=notice
    )


def _short(exc: Exception) -> str:
    if isinstance(exc, httpx.TimeoutException):
        return "timed out"
    if isinstance(exc, httpx.HTTPStatusError):
        return f"HTTP {exc.response.status_code}"
    return type(exc).__name__
