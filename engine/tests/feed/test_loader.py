from __future__ import annotations

import os
from collections.abc import Callable
from importlib import resources
from pathlib import Path

import httpx
import pytest

from modelsure import __version__
from modelsure.feed import FEED_URL, load_feed
from modelsure.feed.loader import public_key, verify

DATA = resources.files("modelsure.feed") / "data"
BODY = (DATA / "models.json").read_bytes()
SIG = (DATA / "models.json.sig").read_bytes()
ENV: dict[str, str] = {}

Handler = Callable[[httpx.Request], httpx.Response]


def serve(
    body: bytes = BODY, sig: bytes = SIG, status: int = 200
) -> tuple[httpx.Client, list[httpx.Request]]:
    """An httpx client answered in memory; no test touches the network."""
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(status, content=sig if request.url.path.endswith(".sig") else body)

    return httpx.Client(transport=httpx.MockTransport(handler)), seen


def unreachable() -> httpx.Client:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no route to host", request=request)

    return httpx.Client(transport=httpx.MockTransport(handler))


def must_not_call() -> httpx.Client:
    def handler(request: httpx.Request) -> httpx.Response:
        raise AssertionError(f"unexpected network call to {request.url}")

    return httpx.Client(transport=httpx.MockTransport(handler))


def test_the_bundled_feed_is_signed_by_the_pinned_key() -> None:
    assert verify(BODY, SIG, public_key())
    assert not verify(BODY.replace(b"gpt-4o", b"gpt-4x", 1), SIG, public_key())


def test_offline_uses_the_bundled_copy_without_a_network_call(tmp_path: Path) -> None:
    feed = load_feed(offline=True, data_dir=tmp_path, client=must_not_call(), environ=ENV)
    assert feed.origin == "bundled"
    assert feed.notice == f"Using the model feed bundled with this version ({feed.as_of})."


def test_modelsure_feed_off_means_offline(tmp_path: Path) -> None:
    feed = load_feed(data_dir=tmp_path, client=must_not_call(), environ={"MODELSURE_FEED": "off"})
    assert feed.origin == "bundled"


def test_a_verified_download_is_used_and_cached(tmp_path: Path) -> None:
    client, seen = serve()
    feed = load_feed(data_dir=tmp_path, client=client, environ=ENV)
    assert (feed.origin, feed.notice) == ("network", None)
    assert [str(r.url) for r in seen] == [FEED_URL, f"{FEED_URL}.sig"]
    assert seen[0].headers["user-agent"] == f"modelsure/{__version__}"
    assert (tmp_path / "feed" / "models.json").read_bytes() == BODY
    assert (tmp_path / "feed" / "models.json.sig").read_bytes() == SIG


def test_a_fresh_cache_saves_the_network_call(tmp_path: Path) -> None:
    load_feed(data_dir=tmp_path, client=serve()[0], environ=ENV)
    feed = load_feed(data_dir=tmp_path, client=must_not_call(), environ=ENV)
    assert feed.origin == "cache"


def test_a_tampered_download_is_refused(tmp_path: Path) -> None:
    client, _ = serve(body=BODY.replace(b'"gpt-6-luna"', b'"gpt-6-lunar"'))
    feed = load_feed(data_dir=tmp_path, client=client, environ=ENV)
    assert feed.origin == "bundled"
    assert feed.notice == (
        f"Model feed: the feed from {FEED_URL} failed its signature check and was not used; "
        f"using the copy from {feed.as_of}."
    )
    assert not (tmp_path / "feed").exists(), "nothing unverified is cached"


def test_a_missing_signature_is_refused(tmp_path: Path) -> None:
    feed = load_feed(data_dir=tmp_path, client=serve(sig=b"")[0], environ=ENV)
    assert feed.origin == "bundled"
    assert "failed its signature check" in (feed.notice or "")


@pytest.mark.parametrize(
    ("client", "reason"),
    [(unreachable, "ConnectError"), (lambda: serve(status=404)[0], "HTTP 404")],
)
def test_an_unreachable_feed_falls_back_quietly(
    tmp_path: Path, client: Callable[[], httpx.Client], reason: str
) -> None:
    feed = load_feed(data_dir=tmp_path, client=client(), environ=ENV)
    assert feed.origin == "bundled"
    assert (
        feed.notice
        == f"Model feed: could not reach {FEED_URL} ({reason}); using the copy from {feed.as_of}."
    )


def test_a_stale_cache_beats_the_bundled_copy_when_offline_from_the_network(tmp_path: Path) -> None:
    load_feed(data_dir=tmp_path, client=serve()[0], environ=ENV)
    old = (tmp_path / "feed" / "models.json").stat().st_mtime - 7 * 3600
    os.utime(tmp_path / "feed" / "models.json", (old, old))
    feed = load_feed(data_dir=tmp_path, client=unreachable(), environ=ENV)
    assert feed.origin == "cache"


def test_a_cache_that_fails_its_check_is_ignored(tmp_path: Path) -> None:
    cache = tmp_path / "feed"
    cache.mkdir()
    (cache / "models.json").write_bytes(BODY.replace(b"gpt-4o", b"gpt-4x", 1))
    (cache / "models.json.sig").write_bytes(SIG)
    feed = load_feed(data_dir=tmp_path, client=unreachable(), environ=ENV)
    assert feed.origin == "bundled"


def test_the_data_dir_comes_from_the_environment(tmp_path: Path) -> None:
    load_feed(client=serve()[0], environ={"MODELSURE_DATA_DIR": str(tmp_path / "home")})
    assert (tmp_path / "home" / "feed" / "models.json").is_file()
