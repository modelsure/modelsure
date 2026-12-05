"""Updating the model feed without internet: a file source, `feed import`, and key rotation."""

from __future__ import annotations

import base64
from importlib import resources
from pathlib import Path

import pytest
from click.testing import CliRunner
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from modelsure.cli import main
from modelsure.feed import FeedImportError, feed_status, import_feed, load_feed, loader

DATA = resources.files("modelsure.feed") / "data"
BODY = (DATA / "models.json").read_bytes()
SIG = (DATA / "models.json.sig").read_bytes()


def _copy(folder: Path, body: bytes = BODY, sig: bytes = SIG) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "models.json").write_bytes(body)
    (folder / "models.json.sig").write_bytes(sig)
    return folder / "models.json"


def test_a_file_source_is_used_when_its_signature_checks_out(tmp_path: Path) -> None:
    path = _copy(tmp_path / "mirror")
    feed = load_feed(environ={"MODELSURE_FEED": path.as_uri()}, data_dir=tmp_path)
    assert feed.origin == "file" and feed.notice is None


def test_a_tampered_file_is_refused_and_says_so(tmp_path: Path) -> None:
    path = _copy(tmp_path / "mirror", body=BODY.replace(b"gpt-4o", b"gpt-4x", 1))
    feed = load_feed(environ={"MODELSURE_FEED": path.as_uri()}, data_dir=tmp_path)
    assert feed.origin == "bundled"
    assert feed.notice is not None and "failed its signature check" in feed.notice


def test_import_puts_a_signed_copy_in_the_cache(tmp_path: Path) -> None:
    path = _copy(tmp_path / "usb")
    imported = import_feed(path, data_dir=tmp_path / "data", environ={})
    assert (tmp_path / "data" / "feed" / "models.json").read_bytes() == BODY
    status = feed_status(data_dir=tmp_path / "data", environ={})
    assert status["cached_as_of"] == imported.as_of.isoformat()
    assert status["pinned_keys"] == 1


def test_import_refuses_an_unsigned_or_tampered_file(tmp_path: Path) -> None:
    path = _copy(tmp_path / "usb", body=BODY + b" ")
    with pytest.raises(FeedImportError, match="not signed by the ModelSure feed key"):
        import_feed(path, data_dir=tmp_path / "data", environ={})
    (tmp_path / "usb" / "models.json.sig").unlink()
    with pytest.raises(FeedImportError, match="No signature at"):
        import_feed(path, data_dir=tmp_path / "data", environ={})
    assert not (tmp_path / "data" / "feed").exists()


def test_a_feed_signed_by_the_next_key_is_trusted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    next_key = Ed25519PrivateKey.generate()
    current = loader.public_keys()
    monkeypatch.setattr(loader, "public_keys", lambda: [*current, next_key.public_key()])
    sig = base64.b64encode(next_key.sign(BODY))
    assert loader.verify_any(BODY, sig)
    path = _copy(tmp_path / "usb", sig=sig)
    import_feed(path, data_dir=tmp_path / "data", environ={})


def test_an_imported_copy_newer_than_the_bundled_one_is_used_offline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    key = Ed25519PrivateKey.generate()
    current = loader.public_keys()
    monkeypatch.setattr(loader, "public_keys", lambda: [*current, key.public_key()])
    bundled_as_of = loader.load_bundled().as_of.isoformat()
    newer = BODY.replace(f'"as_of": "{bundled_as_of}"'.encode(), b'"as_of": "2099-01-01"', 1)
    path = _copy(tmp_path / "usb", body=newer, sig=base64.b64encode(key.sign(newer)))
    import_feed(path, data_dir=tmp_path / "data", environ={})
    feed = load_feed(data_dir=tmp_path / "data", environ={"MODELSURE_FEED": "off"})
    assert (feed.origin, feed.as_of.isoformat()) == ("cache", "2099-01-01")
    assert feed.notice == "Using the imported model feed (2099-01-01)."


def test_feed_commands(tmp_path: Path) -> None:
    path = _copy(tmp_path / "usb")
    base = ["--config", str(tmp_path / "none.yaml"), "--data-dir", str(tmp_path / "data")]
    (tmp_path / "none.yaml").write_text("{}\n", encoding="utf-8")
    runner = CliRunner()
    before = runner.invoke(main, [*base, "feed", "status"])
    assert before.exit_code == 0, before.output
    assert "Cached copy:   none yet" in before.output
    imported = runner.invoke(main, [*base, "feed", "import", str(path)])
    assert imported.exit_code == 0, imported.output
    assert imported.output.startswith("Imported the model feed from ")
    after = runner.invoke(main, [*base, "feed", "status"])
    assert "hours ago" in after.output
