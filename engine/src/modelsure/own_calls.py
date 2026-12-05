"""ModelSure's own test calls, marked on the way out and dropped on the way back in.

When ModelSure tests a model through your gateway, the gateway logs that call like any other and
its logging callback sends it straight back to ModelSure. Left alone, test answers would become
"traffic" and end up in the next benchmark. So every call ModelSure makes carries three marks an
OpenAI-compatible request can hold, and every ingest path and importer drops records that carry
any of them, counted under :data:`SKIP_REASON`:

- the ``x-modelsure-run`` header (LiteLLM copies ``x-`` headers into its logs);
- ``user: "modelsure-test"`` in the body (LiteLLM logs it as the end user, OpenAI-style logs keep
  it as ``user``);
- through a LiteLLM proxy only, ``metadata: {"tags": ["modelsure-test"], ...}``: the proxy files
  these as request tags. Other endpoints are not sent ``metadata``, which some refuse.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

HEADER = "x-modelsure-run"
MARK = "modelsure-test"
SKIP_REASON = "ModelSure's own test call"

#: Fields that hold what was said, never who sent it: a user may well type "modelsure-test".
_TEXT_FIELDS = frozenset(
    {
        "messages",
        "response",
        "choices",
        "content",
        "input",
        "output",
        "prompt",
        "completion",
        "tools",
        "functions",
        "events",
    }
)
_RUN_KEYS = frozenset({HEADER, "modelsure_run", "modelsure.run"})
_MAX_DEPTH = 6


def headers(run: str | None = None) -> dict[str, str]:
    """Headers for an outbound call."""
    return {HEADER: run or "1"}


def body_fields(*, gateway: bool, run: str | None = None) -> dict[str, Any]:
    """Body fields for an outbound call; ``gateway`` when the endpoint is a LiteLLM proxy."""
    fields: dict[str, Any] = {"user": MARK}
    if gateway:
        fields["metadata"] = {"tags": [MARK], "modelsure_run": run or "1"}
    return fields


def is_own(item: Any) -> bool:
    """Whether a raw log item (any format) carries one of ModelSure's marks."""
    return _marked(item, 0)


def _marked(value: Any, depth: int) -> bool:
    if depth > _MAX_DEPTH:
        return False
    if isinstance(value, Mapping):
        for key, inner in value.items():
            name = str(key).lower()
            if name in _TEXT_FIELDS:
                continue
            if name in _RUN_KEYS or name == f"tag:{MARK}" or name.endswith(f".{HEADER}"):
                return True
            if inner == MARK or _marked(inner, depth + 1):
                return True
        return False
    if isinstance(value, list | tuple):
        return any(inner == MARK or _marked(inner, depth + 1) for inner in value)
    if isinstance(value, str):
        return value in (MARK, f"tag:{MARK}", HEADER) or value.endswith(f".{HEADER}")
    return False
