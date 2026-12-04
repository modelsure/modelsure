"""The importer registry: one entry per file shape that ``modelsure import`` understands.

An importer is two small functions. ``sniff`` looks at the first item of a file and says whether
the shape is its own; ``parse_item`` turns one item into a record (or ``None`` for items that are
not model calls, such as embeddings). Shapes that spread one call over several rows, such as Azure
API Management's split log rows, add a ``combine`` step that joins rows into items first.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Any

from modelsure.ingest.record import RequestRecord

Located = tuple[str, Any]
"""An item and where it came from (``"calls.jsonl line 12"``), for error messages."""


class ImportFailed(Exception):
    """Nothing could be imported. The message says what happened and what to change."""


@dataclass(frozen=True)
class Importer:
    """One file shape.

    ``beta`` marks shapes built from the vendor's documentation rather than real exports; the CLI
    says so, so a mismatch is reported rather than guessed around.
    """

    name: str
    description: str
    sniff: Callable[[dict[str, Any]], bool]
    parse_item: Callable[[Any], RequestRecord | None]
    combine: Callable[[Iterator[Located]], Iterator[Located]] | None = None
    beta: bool = False


_REGISTRY: dict[str, Importer] = {}


def register(importer: Importer) -> None:
    """Add an importer. Later registrations are tried first when detecting a format."""
    _REGISTRY[importer.name] = importer


def importers() -> list[Importer]:
    """Every registered importer, in registration order."""
    return list(_REGISTRY.values())


def get_importer(name: str) -> Importer:
    try:
        return _REGISTRY[name]
    except KeyError:
        known = ", ".join(sorted(_REGISTRY))
        raise ImportFailed(f"Unknown format '{name}'. Known formats: {known}.") from None


def sniff_item(item: Any) -> Importer | None:
    """The importer that recognises ``item``, trying the most specific (latest) first."""
    if not isinstance(item, dict):
        return None
    for importer in reversed(importers()):
        if importer.sniff(item):
            return importer
    return None
