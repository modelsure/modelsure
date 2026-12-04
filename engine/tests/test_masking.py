"""Secrets never reach storage, and ordinary text is left alone."""

from __future__ import annotations

import pytest

from modelsure.ingest.masking import Masker, mask_value


@pytest.mark.parametrize(
    ("text", "kind"),
    [
        ("key sk-proj-abcdefghijklmnopqrstuvwxyz123456", "API_KEY"),
        ("anthropic sk-ant-api03-abcdefghijklmnopqrstuvwx", "API_KEY"),
        ("aws AKIAIOSFODNN7EXAMPLE here", "AWS_KEY"),
        ("token ghp_abcdefghijklmnopqrstuvwxyz0123456789AB", "API_KEY"),
        ("google AIzaSyA1234567890abcdefghijklmnopqrstuv", "API_KEY"),
        ("Authorization: Bearer abcdefghijklmnop1234567890", "TOKEN"),
        ("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123", "TOKEN"),
        ("write to jane.doe@example.com today", "EMAIL"),
        ("card 4242 4242 4242 4242 expires soon", "CARD"),
        ("password: hunter2secret", "PASSWORD"),
        ("ingest msk_ing_AbCdEfGhIjKlMnOpQrStUv123456", "API_KEY"),
    ],
)
def test_masks_each_kind_of_secret(text: str, kind: str) -> None:
    masked = mask_value(text)
    assert f"<{kind}_1>" in masked


def test_placeholders_are_consistent_within_one_request() -> None:
    masker = Masker()
    first = masker.mask_text("Email a@example.com and b@example.com")
    second = masker.mask_text("Reply to a@example.com")
    assert first == "Email <EMAIL_1> and <EMAIL_2>"
    assert second == "Reply to <EMAIL_1>"
    assert masker.masked_count == 2


def test_leaves_ordinary_numbers_and_words_alone() -> None:
    text = "Order 1234567890123 shipped on 2026-12-05; call +44 20 7946 0958 about invoice 42."
    assert mask_value(text) == text


def test_masks_inside_nested_json() -> None:
    value = {"messages": [{"role": "user", "content": "my key is sk-abcdefghijklmnopqrstuvwx1234"}]}
    assert mask_value(value)["messages"][0]["content"] == "my key is <API_KEY_1>"
