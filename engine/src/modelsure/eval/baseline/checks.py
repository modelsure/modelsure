"""Deterministic checks and the "same answer" test. Pure functions, no I/O.

Checks are inferred from what the current model already does, because that is the behaviour the
application was built around: if it always answers in JSON with a ``priority`` field, a new model
that drops the field breaks the application whatever a judge thinks of its prose.

A check only counts against the new model on cases where the current model passed it. When both
fail, the case goes to the judge like any other disagreement.
"""

from __future__ import annotations

import json
import re
from collections.abc import Sequence
from dataclasses import replace
from typing import Any

from modelsure.eval.types import BenchCase, CheckSpec, Output

JSON_SHARE_FOR_CHECK = 0.8
ENUM_MAX_VALUES = 12
ENUM_MIN_CASES = 20

_REFUSAL = re.compile(
    r"^\s*(?:i'?m sorry,? but |sorry,? )?(?:i|we) (?:can(?:no|')t|cannot|am unable to|won'?t|"
    r"am not able to) (?:help|assist|comply|provide|do that|answer)",
    re.IGNORECASE,
)
_SPACE = re.compile(r"\s+")

CHECKS: dict[str, CheckSpec] = {
    "valid_json": CheckSpec(
        "valid_json", "deterministic", "The answer is valid JSON, as the current model's is.",
        "the valid JSON check", "valid JSON",
    ),
    "json_fields": CheckSpec(
        "json_fields", "deterministic",
        "The answer has every field the current model returned, with the same kind of value.",
        "the required fields check", "required fields",
    ),
    "tool_call": CheckSpec(
        "tool_call", "deterministic",
        "Calls the same tool as the current model, with the same argument names.",
        "the tool call check", "tool call",
    ),
    "not_empty": CheckSpec(
        "not_empty", "deterministic", "Gives an answer instead of an empty reply.",
        "the empty answer check", "not empty",
    ),
    "no_refusal": CheckSpec(
        "no_refusal", "deterministic", "Does not refuse a request the current model answered.",
        "the refusal check", "no refusal",
    ),
}  # fmt: skip


def parse_json(text: str | None) -> Any:
    """The JSON value in ``text``, tolerating a Markdown code fence. ``None`` if there is none."""
    if text is None:
        return None
    stripped = text.strip()
    fence = re.match(r"^```(?:json)?\s*([\s\S]*?)\s*```$", stripped)
    if fence:
        stripped = fence.group(1)
    if not stripped or stripped[0] not in "[{":
        return None
    try:
        return json.loads(stripped)
    except ValueError:
        return None


def _kind(value: Any) -> str:
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, int | float):
        return "number"
    return {str: "string", list: "array", dict: "object", type(None): "null"}.get(
        type(value), "other"
    )


def infer_checks(cases: Sequence[BenchCase]) -> tuple[CheckSpec, ...]:
    """The checks that apply to this benchmark, inferred from the current model's answers."""
    checks = [CHECKS["not_empty"], CHECKS["no_refusal"]]
    with_text = [c for c in cases if c.baseline.content and not c.baseline.tool_calls]
    parsed = [parse_json(c.baseline.content) for c in with_text]
    objects = [p for p in parsed if isinstance(p, dict)]
    if with_text and sum(p is not None for p in parsed) / len(with_text) >= JSON_SHARE_FOR_CHECK:
        checks.append(CHECKS["valid_json"])
        if objects:
            enums: dict[str, list[str]] = {}
            if len(objects) >= ENUM_MIN_CASES:
                for key in set().union(*(o.keys() for o in objects)):
                    values = [o[key] for o in objects if isinstance(o.get(key), str)]
                    if len(values) == len(objects):
                        distinct = sorted(set(values))
                        if len(distinct) <= ENUM_MAX_VALUES and len(distinct) < len(values) / 2:
                            enums[key] = distinct
            checks.append(replace(CHECKS["json_fields"], spec={"enums": enums}))
    if any(c.baseline.tool_calls for c in cases):
        checks.append(CHECKS["tool_call"])
    return tuple(checks)


def _check_json_fields(baseline: Any, candidate: Any, enums: dict[str, list[str]]) -> bool:
    if not isinstance(baseline, dict):
        return True
    if not isinstance(candidate, dict):
        return False
    for key, value in baseline.items():
        if key not in candidate or _kind(candidate[key]) != _kind(value):
            return False
        allowed = enums.get(key)
        if allowed and candidate[key] not in allowed:
            return False
    return True


def _argument_keys(call: dict[str, Any]) -> set[str] | None:
    parsed = parse_json(call.get("arguments") or "{}")
    return set(parsed) if isinstance(parsed, dict) else None


def _check_tool_calls(baseline: Output, candidate: Output) -> bool:
    expected = baseline.tool_calls or []
    found = candidate.tool_calls or []
    if [c["name"] for c in expected] != [c["name"] for c in found]:
        return False
    for wanted, got in zip(expected, found, strict=True):
        wanted_keys, got_keys = _argument_keys(wanted), _argument_keys(got)
        if got_keys is None or (wanted_keys is not None and wanted_keys != got_keys):
            return False
    return True


def _passes(check: CheckSpec, baseline: Output, candidate: Output) -> bool:
    if check.id == "not_empty":
        return not candidate.is_empty
    if check.id == "no_refusal":
        return not _REFUSAL.match(candidate.content or "")
    if check.id == "valid_json":
        return candidate.tool_calls is not None or parse_json(candidate.content) is not None
    if check.id == "json_fields":
        return _check_json_fields(
            parse_json(baseline.content), parse_json(candidate.content), check.spec.get("enums", {})
        )
    if check.id == "tool_call":
        return _check_tool_calls(baseline, candidate)
    return True


def _applies(check: CheckSpec, baseline: Output) -> bool:
    """Whether the check means anything for this case at all."""
    if check.id in ("valid_json", "json_fields"):
        return not baseline.tool_calls and parse_json(baseline.content) is not None
    if check.id == "tool_call":
        return bool(baseline.tool_calls)
    return True


def failed_checks(checks: Sequence[CheckSpec], baseline: Output, candidate: Output) -> list[str]:
    """Ids of checks the current model passes on this case and the candidate fails."""
    return [
        check.id
        for check in checks
        if _applies(check, baseline)
        and _passes(check, baseline, baseline)
        and not _passes(check, baseline, candidate)
    ]


def _normal_text(text: str | None) -> str:
    return _SPACE.sub(" ", (text or "").strip().casefold()).rstrip(" .!")


def _normal_json(value: Any) -> Any:
    if isinstance(value, str):
        return _normal_text(value)
    if isinstance(value, list):
        return [_normal_json(v) for v in value]
    if isinstance(value, dict):
        return {k: _normal_json(v) for k, v in sorted(value.items())}
    return value


def same_answer(a: Output, b: Output) -> bool:
    """True when two answers say the same thing once formatting is set aside.

    JSON is compared as data (key order, spacing and letter case of string values ignored),
    tool calls by name and arguments, and text after folding case and whitespace.
    """
    if a.tool_calls or b.tool_calls:
        if not a.tool_calls or not b.tool_calls or len(a.tool_calls) != len(b.tool_calls):
            return False
        return all(
            x["name"] == y["name"]
            and _normal_json(parse_json(x.get("arguments") or "{}"))
            == _normal_json(parse_json(y.get("arguments") or "{}"))
            for x, y in zip(a.tool_calls, b.tool_calls, strict=True)
        ) and _normal_text(a.content) == _normal_text(b.content)
    left, right = parse_json(a.content), parse_json(b.content)
    if left is not None and right is not None:
        return bool(_normal_json(left) == _normal_json(right))
    return _normal_text(a.content) == _normal_text(b.content)
