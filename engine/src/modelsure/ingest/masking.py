"""Secret masking, applied to every request before anything is written.

Masking replaces each distinct secret with a typed placeholder (``<EMAIL_1>``, ``<API_KEY_2>``)
that stays the same within one request. A replayed conversation therefore still reads
coherently ("send it to <EMAIL_1>") while the value itself never reaches disk.

The patterns are deliberately conservative: a missed secret is bad, but so is mangling ordinary
numbers and words into placeholders, which would change what the models are tested on.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass, field
from functools import partial
from typing import Any


@dataclass(frozen=True)
class _Pattern:
    kind: str
    regex: re.Pattern[str]
    accept: Callable[[str], bool] = lambda _: True


def _luhn_ok(candidate: str) -> bool:
    digits = [int(c) for c in candidate if c.isdigit()]
    if not 13 <= len(digits) <= 19:
        return False
    total = 0
    for index, digit in enumerate(reversed(digits)):
        if index % 2 == 1:
            digit *= 2
            if digit > 9:
                digit -= 9
        total += digit
    return total % 10 == 0


# Order matters: specific key formats first, so a provider key is not half-eaten by a generic rule.
_PATTERNS: tuple[_Pattern, ...] = (
    _Pattern(
        "PRIVATE_KEY",
        re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----"),
    ),
    _Pattern("API_KEY", re.compile(r"\bsk-ant-[A-Za-z0-9_\-]{20,}")),
    _Pattern("API_KEY", re.compile(r"\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_\-]{20,}")),
    _Pattern("API_KEY", re.compile(r"\bmsk_[a-z]{3}_[A-Za-z0-9]{16,}")),
    _Pattern("API_KEY", re.compile(r"\b[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}")),
    _Pattern("API_KEY", re.compile(r"\bAIza[0-9A-Za-z_\-]{35}")),
    _Pattern("API_KEY", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{36,}")),
    _Pattern("API_KEY", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{40,}")),
    _Pattern("API_KEY", re.compile(r"\bxox[abposr]-[A-Za-z0-9\-]{10,}")),
    _Pattern("API_KEY", re.compile(r"\bhf_[A-Za-z0-9]{30,}")),
    _Pattern("AWS_KEY", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    _Pattern(
        "AWS_SECRET",
        re.compile(r"(?i)(?<=aws_secret_access_key)[\s\"':=]+[A-Za-z0-9/+=]{40}\b"),
    ),
    _Pattern(
        "TOKEN", re.compile(r"\beyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]+")
    ),
    _Pattern("TOKEN", re.compile(r"(?i)(?<=bearer )[A-Za-z0-9\-._~+/]{16,}=*")),
    _Pattern(
        "PASSWORD",
        re.compile(r"(?i)(?<=password)[\"']?\s*[:=]\s*[\"']?[^\s\"',;]{6,}"),
    ),
    _Pattern("EMAIL", re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b")),
    _Pattern("CARD", re.compile(r"\b(?:\d[ \-]?){12,18}\d\b"), _luhn_ok),
)


@dataclass
class Masker:
    """Masks one request. Create a new one per request so placeholders restart at 1."""

    seen: dict[str, str] = field(default_factory=dict)
    counts: dict[str, int] = field(default_factory=dict)

    def mask_text(self, text: str) -> str:
        for pattern in _PATTERNS:
            text = pattern.regex.sub(partial(self._replace, pattern), text)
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

    def _replace(self, pattern: _Pattern, match: re.Match[str]) -> str:
        found = match.group(0)
        if not pattern.accept(found):
            return found
        stripped = found.strip()
        # Keep the separator in look-behind patterns ("password: secret" -> "password: <...>").
        lead = found[: len(found) - len(found.lstrip(" \"':="))]
        secret = stripped.lstrip("\"':= ")
        if secret.startswith("<") and secret.endswith(">"):
            return found
        placeholder = self.seen.get(secret)
        if placeholder is None:
            self.counts[pattern.kind] = self.counts.get(pattern.kind, 0) + 1
            placeholder = f"<{pattern.kind}_{self.counts[pattern.kind]}>"
            self.seen[secret] = placeholder
        return f"{lead}{placeholder}"


def mask_value(value: Any) -> Any:
    """Mask one standalone value with a fresh :class:`Masker`."""
    return Masker().mask(value)
