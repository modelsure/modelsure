"""Check API answers against the data contract.

``contract.schema.json`` is generated from ``fixtures/types.ts`` and the app's ``DataSource.ts``
by ``node scripts/contract-schema.mjs``. This module validates the small part of JSON Schema that
generator writes (types, constants, enums, unions, objects, arrays, references), and reports the
first mismatch by its path, so a failing test says exactly which field drifted.
"""

from __future__ import annotations

import json
from functools import cache
from pathlib import Path
from typing import Any

SCHEMA = Path(__file__).with_name("contract.schema.json")
_TYPES: dict[str, Any] = {
    "string": str,
    "number": (int, float),
    "boolean": bool,
    "null": type(None),
    "object": dict,
    "array": list,
}


@cache
def definitions() -> dict[str, Any]:
    loaded: dict[str, Any] = json.loads(SCHEMA.read_text(encoding="utf-8"))["definitions"]
    return loaded


def problems(schema: dict[str, Any], value: Any, path: str = "$") -> list[str]:
    """Every way ``value`` breaks ``schema``; empty when it fits."""
    if "$ref" in schema:
        return problems(definitions()[schema["$ref"].rsplit("/", 1)[1]], value, path)
    if "anyOf" in schema:
        options = [problems(option, value, path) for option in schema["anyOf"]]
        if any(not found for found in options):
            return []
        return [f"{path}: {value!r:.80} fits none of the allowed shapes ({options[-1][0]})"]
    if "const" in schema:
        return (
            []
            if value == schema["const"]
            else [f"{path}: expected {schema['const']!r}, got {value!r:.80}"]
        )
    if "enum" in schema:
        return (
            []
            if value in schema["enum"]
            else [f"{path}: {value!r:.80} is not one of {schema['enum']}"]
        )
    kind = schema.get("type")
    if kind is None:
        return []
    expected = _TYPES[kind]
    if not isinstance(value, expected) or (kind == "number" and isinstance(value, bool)):
        return [f"{path}: expected {kind}, got {type(value).__name__} {value!r:.80}"]
    if kind == "array":
        return [
            p
            for i, item in enumerate(value)
            for p in problems(schema["items"], item, f"{path}[{i}]")
        ]
    if kind != "object":
        return []
    found = [f"{path}: missing '{key}'" for key in schema.get("required", []) if key not in value]
    properties = schema.get("properties", {})
    extra = schema.get("additionalProperties", True)
    for key, item in value.items():
        if key in properties:
            found += problems(properties[key], item, f"{path}.{key}")
        elif extra is False:
            found.append(f"{path}: unexpected field '{key}'")
        elif isinstance(extra, dict):
            found += problems(extra, item, f"{path}.{key}")
    return found


def assert_shape(name: str, value: Any) -> None:
    """Fail unless ``value`` is a contract ``name``; ``"Workload[]"`` means a list of them."""
    schema: dict[str, Any] = {"$ref": f"#/definitions/{name.removesuffix('[]')}"}
    if name.endswith("[]"):
        schema = {"type": "array", "items": schema}
    found = problems(schema, value)
    assert not found, f"{name} does not match the contract:\n  " + "\n  ".join(found[:10])
