"""Fetch, verify and cache the model feed, falling back to the copy bundled with this release.

Order of preference: a cached copy younger than `max_age`; a fresh download; the cached copy; the
bundled copy. Every copy is checked against the Ed25519 public keys pinned in this package
(`feed-public.pem`, and `feed-public-next.pem` while a new key is being rolled out), so a mirror,
a file or a cache can be trusted exactly as much as the original. Failures never raise: the
caller always gets a usable feed, with `Feed.notice` saying in one line what happened.

`MODELSURE_FEED` picks the source: `off` for the bundled copy only, an `https://` URL for a mirror,
or `file:///path/models.json` for a copy on disk (its `.sig` must sit beside it). Machines with no
internet can also take a signed copy with `modelsure feed import` (see :func:`import_feed`).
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
from urllib.parse import unquote, urlparse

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

    `offline=True`, or `MODELSURE_FEED=off` in the environment, makes no network call: it uses
    the bundled copy, or a newer one brought in with `modelsure feed import`. `data_dir`
    defaults to `$MODELSURE_DATA_DIR` or `~/.modelsure`; the cache lives in its `feed/` folder.
    `client` lets tests and callers supply their own httpx client.
    """
    environ = os.environ if environ is None else environ
    bundled = load_bundled()
    source = environ.get("MODELSURE_FEED", "").strip()
    if offline or source.lower() in {"off", "false", "0", "no"}:
        # No network, but a newer copy brought in with `modelsure feed import` still counts.
        imported, _ = _read_cache(_data_dir(data_dir, environ) / "feed")
        if imported is not None and imported.as_of > bundled.as_of:
            return _with(imported, notice=f"Using the imported model feed ({imported.as_of}).")
        return _with(
            bundled, notice=f"Using the model feed bundled with this version ({bundled.as_of})."
        )
    if source.lower().startswith("file:"):
        return _from_file(_file_path(source), bundled)
    if source.lower().startswith(("https://", "http://")):
        url = source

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
            if verify_any(body, sig):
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
    if not verify_any(body, sig):
        raise FeedError("the bundled model feed failed its signature check; reinstall modelsure")
    return Feed.from_json(json.loads(body), origin="bundled")


#: The pinned keys: the current one, and the next one while the signing key is being rotated.
KEY_FILES = ("feed-public.pem", "feed-public-next.pem")


def public_key() -> Ed25519PublicKey:
    """The feed signing key pinned in this package."""
    return public_keys()[0]


def public_keys() -> list[Ed25519PublicKey]:
    """Every pinned feed key. A feed signed by any of them is trusted.

    To rotate: ship the new public key as `feed-public-next.pem` in one release, start signing
    with it, then make it `feed-public.pem` in a later release.
    """
    data = resources.files("modelsure.feed") / "data"
    keys = []
    for name in KEY_FILES:
        file = data / name
        if not file.is_file():
            continue
        key = load_pem_public_key(file.read_bytes())
        if not isinstance(key, Ed25519PublicKey):
            raise FeedError(f"the pinned key {name} is not an Ed25519 key; reinstall modelsure")
        keys.append(key)
    if not keys:
        raise FeedError("no feed key is pinned in this package; reinstall modelsure")
    return keys


def verify_any(body: bytes, sig: bytes) -> bool:
    """True when ``sig`` is a signature of ``body`` by any pinned key."""
    return any(verify(body, sig, key) for key in public_keys())


class FeedImportError(Exception):
    """A feed file could not be imported. The message says why and what to do."""


def import_feed(
    path: Path,
    sig_path: Path | None = None,
    *,
    data_dir: Path | None = None,
    environ: Mapping[str, str] | None = None,
) -> Feed:
    """Check a signed feed file and make it the cached copy, for machines with no internet.

    The signature is still checked against the pinned keys: a file that fails is refused.
    """
    environ = os.environ if environ is None else environ
    sig_path = sig_path or path.with_name(path.name + ".sig")
    try:
        body = path.read_bytes()
    except OSError:
        raise FeedImportError(f"{path} cannot be read. Check the path.") from None
    try:
        sig = sig_path.read_bytes()
    except OSError:
        raise FeedImportError(
            f"No signature at {sig_path}. Copy models.json.sig next to the file, or pass --sig."
        ) from None
    if not verify_any(body, sig):
        raise FeedImportError(
            f"{path.name} is not signed by the ModelSure feed key, so it was not imported. "
            "Download models.json and models.json.sig again from the same place."
        )
    try:
        feed = Feed.from_json(json.loads(body), origin="cache")
    except (ValueError, FeedFormatError) as exc:
        raise FeedImportError(f"{path.name} is not a model feed ({exc}).") from None
    bundled = load_bundled()
    if feed.as_of < bundled.as_of:
        raise FeedImportError(
            f"{path.name} is from {feed.as_of}, older than the copy bundled with this version "
            f"({bundled.as_of}). Nothing was changed."
        )
    cache_dir = _data_dir(data_dir, environ) / "feed"
    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
        for name, data in (("models.json.sig", sig), ("models.json", body)):
            tmp = cache_dir / f".{name}.tmp"
            tmp.write_bytes(data)
            tmp.replace(cache_dir / name)
    except OSError as exc:
        raise FeedImportError(f"Could not write {cache_dir}: {exc.strerror}.") from None
    return feed


def feed_status(
    *, data_dir: Path | None = None, environ: Mapping[str, str] | None = None
) -> dict[str, object]:
    """Which feed copies exist and which one commands use, without any network call."""
    environ = os.environ if environ is None else environ
    bundled = load_bundled()
    cache_dir = _data_dir(data_dir, environ) / "feed"
    cached, age = _read_cache(cache_dir)
    source = environ.get("MODELSURE_FEED", "").strip() or FEED_URL
    return {
        "source": source,
        "bundled_as_of": bundled.as_of.isoformat(),
        "cache": str(cache_dir),
        "cached_as_of": cached.as_of.isoformat() if cached else None,
        "cached_hours_ago": round(age.total_seconds() / 3600, 1) if age is not None else None,
        "pinned_keys": len(public_keys()),
    }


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
    if not verify_any(body, sig):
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


def _file_path(source: str) -> Path:
    """`file:///srv/feed/models.json` → that path."""
    return Path(unquote(urlparse(source).path or source.removeprefix("file:"))).expanduser()


def _from_file(path: Path, bundled: Feed) -> Feed:
    try:
        body = path.read_bytes()
        sig = path.with_name(path.name + ".sig").read_bytes()
    except OSError:
        reason = f"{path} or its .sig file cannot be read"
    else:
        if verify_any(body, sig):
            try:
                feed = Feed.from_json(json.loads(body), origin="file")
            except (ValueError, FeedFormatError) as exc:
                reason = f"{path} is not a model feed ({exc})"
            else:
                if feed.as_of >= bundled.as_of:
                    return feed
                reason = f"{path} is older than the bundled copy"
        else:
            reason = f"{path} failed its signature check and was not used"
    return _with(bundled, notice=f"Model feed: {reason}; using the copy from {bundled.as_of}.")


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
