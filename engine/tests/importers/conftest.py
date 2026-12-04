"""Shared helpers for the vendor importer tests: the fixture folder, an ingest service, and a way
to lay fixture files out as a vendor's gzipped log folder."""

from __future__ import annotations

import gzip
import shutil
from pathlib import Path

import pytest

from modelsure.config import Settings
from modelsure.ingest import IngestService
from modelsure.store import Store

FIXTURES = Path(__file__).parent.parent / "fixtures" / "importers"


@pytest.fixture
def service(store: Store, settings: Settings) -> IngestService:
    return IngestService(store, settings)


def fixture(vendor: str, name: str) -> Path:
    return FIXTURES / vendor / name


def gzipped_folder(source: Path, folder: Path, parts: int = 2) -> Path:
    """Split ``source`` (JSON Lines) into ``parts`` gzipped files under nested folders, as a
    bucket delivery lays them out, and return the top folder."""
    lines = source.read_text(encoding="utf-8").splitlines(keepends=True)
    size = -(-len(lines) // parts)
    for index in range(parts):
        target = folder / "2026" / "11" / f"{30 - index:02d}" / f"part-{index}.json.gz"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(
            gzip.compress("".join(lines[index * size : (index + 1) * size]).encode())
        )
    return folder


def copy_to(source: Path, folder: Path) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    return Path(shutil.copy(source, folder / source.name))
