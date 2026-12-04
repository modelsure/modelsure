"""Masking, applied to every request before anything is written.

The rules are the SDKs' own table (:data:`modelsure.sdk.scrub.RULES`), so a request is masked
the same way whichever lane it arrived by; the shared vectors in ``sdk/test-vectors/scrub.json``
prove it. Where the SDKs write a label (``[redacted:email]``), the server writes a numbered
placeholder (``<EMAIL_1>``) that stays the same within one request. A replayed conversation
therefore still reads coherently ("send it to <EMAIL_1>") while the value never reaches disk.

Secrets are always masked. Which other categories are masked, and any patterns of your own, come
from ``ingest.mask`` and ``ingest.mask_patterns`` in ``modelsure.yaml``.
"""

from __future__ import annotations

import re
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass, field
from functools import partial
from typing import Any

from modelsure.sdk.scrub import Rule, apply_rule, rules_for


class MaskingError(ValueError):
    """A masking setting cannot be used. The message names it."""


def custom_rules(patterns: Mapping[str, str]) -> tuple[Rule, ...]:
    """Rules from ``ingest.mask_patterns``: a name and a regular expression each."""
    rules: list[Rule] = []
    for name, pattern in patterns.items():
        label = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "custom"
        try:
            compiled = re.compile(pattern)
        except re.error as error:
            raise MaskingError(
                f"ingest.mask_patterns.{name} is not a valid regular expression: {error}."
            ) from None
        rules.append(Rule(f"custom-{label}", "custom", compiled, f"[redacted:{label}]"))
    return tuple(rules)


def build_rules(
    categories: Collection[str] | None = None, patterns: Mapping[str, str] | None = None
) -> tuple[Rule, ...]:
    """The built-in rules for ``categories`` (secrets always), then the custom ones."""
    try:
        built_in = rules_for(categories)
    except ValueError as error:
        raise MaskingError(f"ingest.mask: {error}") from None
    return built_in + custom_rules(patterns or {})


_DEFAULT_RULES = build_rules()
_PLACEHOLDER = re.compile(r"^<[A-Z][A-Z0-9_]*_[0-9]+>$")


@dataclass
class Masker:
    """Masks one request. Create a new one per request so placeholders restart at 1."""

    rules: Sequence[Rule] = _DEFAULT_RULES
    seen: dict[str, str] = field(default_factory=dict)
    counts: dict[str, int] = field(default_factory=dict)

    def mask_text(self, text: str) -> str:
        for rule in self.rules:
            text = apply_rule(rule, text, partial(self._placeholder, rule))
        return text

    def mask(self, value: Any) -> Any:
        """Mask every string inside a JSON-like value, keys included."""
        if isinstance(value, str):
            return self.mask_text(value)
        if isinstance(value, list):
            return [self.mask(item) for item in value]
        if isinstance(value, dict):
            return {
                self.mask(k) if isinstance(k, str) else k: self.mask(v) for k, v in value.items()
            }
        return value

    @property
    def masked_count(self) -> int:
        return sum(self.counts.values())

    def _placeholder(self, rule: Rule, secret: str) -> str:
        if _PLACEHOLDER.match(secret):
            return secret  # Already masked, by this server or an earlier pass.
        placeholder = self.seen.get(secret)
        if placeholder is None:
            self.counts[rule.kind] = self.counts.get(rule.kind, 0) + 1
            placeholder = f"<{rule.kind}_{self.counts[rule.kind]}>"
            self.seen[secret] = placeholder
        return placeholder


def mask_value(value: Any) -> Any:
    """Mask one standalone value with a fresh :class:`Masker` and the default rules."""
    return Masker().mask(value)
