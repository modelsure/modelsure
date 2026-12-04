"""The server masks with the SDKs' rules, as numbered placeholders, before anything is stored."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from modelsure.ingest.masking import Masker, MaskingError, build_rules, mask_value

VECTORS = json.loads(
    (Path(__file__).parents[2] / "sdk" / "test-vectors" / "scrub.json").read_text(encoding="utf-8")
)["vectors"]


def as_labels(text: str) -> str:
    """``<PRIVATE_KEY_1>`` → ``[redacted:private-key]``, to compare with the SDK vectors."""
    return re.sub(
        r"<([A-Z_]+)_[0-9]+>",
        lambda m: f"[redacted:{m.group(1).lower().replace('_', '-')}]",
        text,
    )


@pytest.mark.parametrize("vector", VECTORS, ids=[v["name"] for v in VECTORS])
def test_server_masks_exactly_what_the_sdks_mask(vector: dict[str, object]) -> None:
    categories = vector.get("categories")
    masker = Masker(build_rules(categories if isinstance(categories, list) else None))
    assert as_labels(masker.mask_text(str(vector["input"]))) == vector["expected"]


def test_placeholders_are_consistent_within_one_request() -> None:
    masker = Masker()
    first = masker.mask_text("Email a@example.com and b@example.com")
    second = masker.mask_text("Reply to a@example.com")
    assert first == "Email <EMAIL_1> and <EMAIL_2>"
    assert second == "Reply to <EMAIL_1>"
    assert masker.masked_count == 2


def test_masking_twice_changes_nothing() -> None:
    once = mask_value("password: hunter2secret, key sk-abcdefghijklmnopqrstuvwx1234")
    assert once == "password: <SECRET_1>, key <KEY_1>"
    assert mask_value(once) == once


def test_leaves_ordinary_numbers_and_words_alone() -> None:
    text = "Order 1234567890123 shipped on 2026-12-05; call 020 7946 0958 about invoice 42."
    assert mask_value(text) == text


def test_masks_inside_nested_json_keys_included() -> None:
    value = {"messages": [{"role": "user", "content": "my key is sk-abcdefghijklmnopqrstuvwx1234"}]}
    assert mask_value(value)["messages"][0]["content"] == "my key is <KEY_1>"
    assert mask_value({"ada@example.com": 1}) == {"<EMAIL_1>": 1}


def test_categories_can_be_chosen_but_secrets_stay_on() -> None:
    masker = Masker(build_rules(["network"]))
    text = "From 10.1.2.3, mail ada@example.com, token=abcdef123456"
    assert masker.mask_text(text) == "From <IP_1>, mail ada@example.com, token=<SECRET_1>"


def test_custom_patterns_are_masked_after_the_built_in_rules() -> None:
    masker = Masker(build_rules(None, {"order id": r"\bORD-[0-9]{5}\b"}))
    assert masker.mask_text("Refund ORD-12345 for ada@example.com") == (
        "Refund <ORDER_ID_1> for <EMAIL_1>"
    )


def test_bad_settings_explain_themselves() -> None:
    with pytest.raises(MaskingError, match="Unknown masking category 'phones'"):
        build_rules(["phones"])
    with pytest.raises(MaskingError, match=r"mask_patterns\.broken"):
        build_rules(None, {"broken": "(unclosed"})
