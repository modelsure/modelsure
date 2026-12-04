"""Importers: load past traffic from files so the first comparison does not wait for new traffic.

Each importer knows one file shape and turns its items into records. They are kept in a small
registry, so adding Langfuse or LangSmith exports later means writing one function and one
:func:`register` call, with nothing else to change.
"""

from __future__ import annotations

import gzip
import json
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import IO, Any

from modelsure.ingest.formats import parse_litellm_item, parse_native_item, parse_openai_pair
from modelsure.ingest.record import RecordError, RequestRecord
from modelsure.ingest.service import IngestResult, IngestService


class ImportFailed(Exception):
    """The file could not be imported. The message says what to change."""


@dataclass(frozen=True)
class Importer:
    """One file format. ``sniff`` looks at the first item and says whether it is ours."""

    name: str
    description: str
    sniff: Callable[[dict[str, Any]], bool]
    parse_item: Callable[[Any], RequestRecord | None]


_REGISTRY: dict[str, Importer] = {}


def register(importer: Importer) -> None:
    """Add an importer. Later registrations are tried first when detecting a format."""
    _REGISTRY[importer.name] = importer


def importers() -> list[Importer]:
    return list(_REGISTRY.values())


def get_importer(name: str) -> Importer:
    try:
        return _REGISTRY[name]
    except KeyError:
        known = ", ".join(sorted(_REGISTRY))
        raise ImportFailed(f"Unknown format '{name}'. Known formats: {known}.") from None


register(
    Importer(
        name="native",
        description="ModelSure native requests (what the SDKs send)",
        sniff=lambda item: "model" in item and ("usage" in item or "latency" in item),
        parse_item=parse_native_item,
    )
)
register(
    Importer(
        name="openai",
        description="OpenAI chat-completions request and response pairs",
        sniff=lambda item: isinstance(item.get("request"), dict),
        parse_item=parse_openai_pair,
    )
)
register(
    Importer(
        name="litellm",
        description="LiteLLM StandardLoggingPayload log lines",
        sniff=lambda item: "call_type" in item or "model_parameters" in item,
        parse_item=parse_litellm_item,
    )
)


def _open(path: Path) -> IO[str]:
    if path.suffix == ".gz":
        return gzip.open(path, "rt", encoding="utf-8")
    return path.open(encoding="utf-8")


def iter_items(path: Path) -> Iterator[tuple[str, Any]]:
    """Yield ``(location, item)`` from a JSON Lines file or a JSON array / ``{"requests": []}``."""
    with _open(path) as handle:
        head = handle.read(1)
        while head.isspace():
            head = handle.read(1)
        if head in ("[", "{"):
            rest = handle.read()
            text = head + rest
            try:
                document = json.loads(text)
            except ValueError:
                document = None
            if document is not None:
                items = (
                    document.get("requests", [document]) if isinstance(document, dict) else document
                )
                for index, item in enumerate(items):
                    yield f"item {index + 1}", item
                return
            lines = text.splitlines()
        else:
            lines = (head + handle.read()).splitlines()
    for number, line in enumerate(lines, start=1):
        if not line.strip():
            continue
        try:
            yield f"line {number}", json.loads(line)
        except ValueError:
            yield f"line {number}", RecordError("not valid JSON")


def detect(path: Path) -> Importer:
    """Pick the importer whose ``sniff`` accepts the first item in the file."""
    for _, item in iter_items(path):
        if isinstance(item, dict):
            for importer in reversed(importers()):
                if importer.sniff(item):
                    return importer
        break
    names = ", ".join(i.name for i in importers())
    raise ImportFailed(f"Could not tell the format of {path.name}. Pass --format ({names}).")


def import_file(
    service: IngestService,
    org_id: str,
    path: Path,
    *,
    format_name: str = "auto",
    workload: str | None = None,
    batch_size: int = 500,
) -> IngestResult:
    """Import every item in ``path`` into the store, in batches."""
    if not path.is_file():
        raise ImportFailed(f"{path} does not exist.")
    importer = detect(path) if format_name == "auto" else get_importer(format_name)
    total = IngestResult()
    batch: list[RequestRecord] = []

    def flush() -> None:
        total.merge(service.ingest(org_id, "file", path.name, batch, share_gate=False))
        batch.clear()

    for location, item in iter_items(path):
        try:
            if isinstance(item, RecordError):
                raise item
            record = importer.parse_item(item)
        except RecordError as error:
            total.rejected.append(f"{location}: {error}")
            continue
        if record is None:
            continue
        if workload:
            record.workload = workload
        batch.append(record)
        if len(batch) >= batch_size:
            flush()
    if batch:
        flush()
    return total


__all__ = [
    "ImportFailed",
    "Importer",
    "detect",
    "get_importer",
    "import_file",
    "importers",
    "iter_items",
    "register",
]
