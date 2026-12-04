"""Receiving traffic: parse each format, mask secrets, group into workloads, sample bodies.

The HTTP router is imported on first use, so importers and the CLI can use the parsers without
loading the web framework.
"""

from __future__ import annotations

from importlib import import_module
from typing import Any

from modelsure.ingest.record import RecordError, RequestRecord

_LAZY = {
    "IngestResult": "modelsure.ingest.service",
    "IngestService": "modelsure.ingest.service",
    "create_ingest_app": "modelsure.ingest.router",
    "create_ingest_router": "modelsure.ingest.router",
}


def __getattr__(name: str) -> Any:
    if name in _LAZY:
        return getattr(import_module(_LAZY[name]), name)
    raise AttributeError(f"module 'modelsure.ingest' has no attribute {name!r}")


__all__ = [
    "IngestResult",
    "IngestService",
    "RecordError",
    "RequestRecord",
    "create_ingest_app",
    "create_ingest_router",
]
