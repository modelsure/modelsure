"""Identifiers and small hashing helpers shared by the store and the engine."""

from __future__ import annotations

import hashlib
import json
import secrets
from datetime import UTC, datetime
from typing import Any

_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"


def new_id(prefix: str) -> str:
    """``req_20261205_k3f9q2m1x8z7``: sortable by day, unique, readable in logs."""
    stamp = datetime.now(UTC).strftime("%Y%m%d")
    tail = "".join(secrets.choice(_ALPHABET) for _ in range(12))
    return f"{prefix}_{stamp}_{tail}"


def sha256_hex(data: bytes | str) -> str:
    return hashlib.sha256(data.encode() if isinstance(data, str) else data).hexdigest()


def canonical_json(value: Any) -> str:
    """JSON with sorted keys and no whitespace: equal values give equal bytes and hashes."""
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def utcnow() -> datetime:
    return datetime.now(UTC)
