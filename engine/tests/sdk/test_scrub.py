"""Secrets and personal data are masked the same way in both SDKs (shared vectors)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from modelsure.sdk.scrub import RULES, as_scrubbers, rules_for, scrub_text, scrub_value

VECTORS = json.loads(
    (Path(__file__).parents[3] / "sdk" / "test-vectors" / "scrub.json").read_text(encoding="utf-8")
)["vectors"]


@pytest.mark.parametrize("vector", VECTORS, ids=[v["name"] for v in VECTORS])
def test_shared_vector(vector: dict[str, object]) -> None:
    rules = rules_for(vector["categories"]) if "categories" in vector else None  # type: ignore[arg-type]
    assert scrub_text(str(vector["input"]), rules=rules) == vector["expected"]


@pytest.mark.parametrize("vector", VECTORS, ids=[v["name"] for v in VECTORS])
def test_scrubbing_twice_changes_nothing(vector: dict[str, object]) -> None:
    once = scrub_text(str(vector["input"]))
    assert scrub_text(once) == once


def test_unknown_categories_are_refused() -> None:
    with pytest.raises(ValueError, match="Use any of: secrets, payment"):
        rules_for(["passwords"])


def test_rule_names_are_unique() -> None:
    names = [rule.name for rule in RULES]
    assert len(names) == len(set(names))


def test_nested_values_are_scrubbed_and_keys_kept() -> None:
    value = {
        "messages": [{"role": "user", "content": "mail me at ada@example.com"}],
        "count": 3,
        "flag": None,
    }
    assert scrub_value(value) == {
        "messages": [{"role": "user", "content": "mail me at [redacted:email]"}],
        "count": 3,
        "flag": None,
    }


def test_custom_scrubbers_run_after_the_built_in_rules() -> None:
    def mask_order_ids(text: str) -> str:
        return text.replace("ORD-12345", "[redacted:order]")

    on, extra = as_scrubbers(mask_order_ids)
    assert on is True
    assert (
        scrub_text("ORD-12345 for ada@example.com", extra)
        == "[redacted:order] for [redacted:email]"
    )


def test_scrub_option_shapes() -> None:
    assert as_scrubbers(True) == (True, ())
    assert as_scrubbers(False) == (False, ())
    assert as_scrubbers([str.upper, str.lower]) == (True, (str.upper, str.lower))
