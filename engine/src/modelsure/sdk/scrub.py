"""Mask secrets and personal data in prompts and answers before they leave the process.

The rules live in one ordered table so they are easy to read, review and extend. The TypeScript SDK
(`sdk/js/src/scrub.ts`) has the same table, and both are checked against the shared vectors in
`sdk/test-vectors/scrub.json`, so a request is masked the same way whichever SDK sent it.

| Rule                | Masks                                           | Becomes                  |
|---------------------|-------------------------------------------------|--------------------------|
| `private-key`       | PEM private key blocks                          | `[redacted:private-key]` |
| `jwt`               | JSON web tokens (`eyJ….eyJ….…`)                 | `[redacted:token]`       |
| `bearer`            | `Bearer <token>`, keeping the word `Bearer`     | `[redacted:token]`       |
| `provider-key`      | `sk-…` keys (OpenAI, Anthropic and others)      | `[redacted:key]`         |
| `stripe-key`        | `sk_live_…`, `rk_test_…`, `pk_…`                | `[redacted:key]`         |
| `aws-access-key`    | `AKIA…` and `ASIA…` access key ids              | `[redacted:key]`         |
| `github-token`      | `ghp_…`, `gho_…`, `github_pat_…`                | `[redacted:key]`         |
| `slack-token`       | `xoxb-…` and other Slack tokens                 | `[redacted:key]`         |
| `google-api-key`    | `AIza…` keys                                    | `[redacted:key]`         |
| `secret-assignment` | the value in `password=…`, `"api_key": "…"`     | `[redacted:secret]`      |
| `email`             | email addresses                                 | `[redacted:email]`       |
| `card-number`       | 13 to 19 digit numbers that pass the Luhn check | `[redacted:card]`        |

Masking is idempotent: scrubbing scrubbed text changes nothing. Pass your own functions to
`modelsure.init(scrub=...)` to mask more; they run after these rules on every string.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass
from typing import Any

Scrubber = Callable[[str], str]

_NAME_BOUNDARY = r"(?<![A-Za-z0-9])"


@dataclass(frozen=True)
class Rule:
    """One masking rule. `keep` is how many leading groups of the match stay before the label."""

    name: str
    pattern: re.Pattern[str]
    label: str
    keep: int = 0
    luhn: bool = False


def _rule(
    name: str,
    pattern: str,
    label: str,
    *,
    keep: int = 0,
    ignore_case: bool = False,
    luhn: bool = False,
) -> Rule:
    flags = re.ASCII | (re.IGNORECASE if ignore_case else 0)
    return Rule(name, re.compile(pattern, flags), label, keep, luhn)


RULES: tuple[Rule, ...] = (
    _rule(
        "private-key",
        r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----",
        "[redacted:private-key]",
    ),
    _rule(
        "jwt",
        r"\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}",
        "[redacted:token]",
    ),
    _rule(
        "bearer",
        r"\b(bearer[ \t]+)[A-Za-z0-9._~+/=-]{8,}",
        "[redacted:token]",
        keep=1,
        ignore_case=True,
    ),
    _rule("provider-key", r"\bsk-[A-Za-z0-9_-]{20,}", "[redacted:key]"),
    _rule("stripe-key", r"\b[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}", "[redacted:key]"),
    _rule("aws-access-key", r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b", "[redacted:key]"),
    _rule(
        "github-token",
        r"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})",
        "[redacted:key]",
    ),
    _rule("slack-token", r"\bxox[abposr]-[A-Za-z0-9-]{10,}", "[redacted:key]"),
    _rule("google-api-key", r"\bAIza[0-9A-Za-z_-]{35}", "[redacted:key]"),
    _rule(
        "secret-assignment",
        _NAME_BOUNDARY
        + r"(api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token"
        r"|access[_-]?key|secret|password|passwd|pwd|token)"
        r"([\"']?[ \t]*[:=][ \t]*[\"']?)"
        r"[^ \t\r\n\"',;&\[][^ \t\r\n\"',;&]{5,}",
        "[redacted:secret]",
        keep=2,
        ignore_case=True,
    ),
    _rule(
        "email",
        r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b",
        "[redacted:email]",
    ),
    _rule("card-number", r"\b(?:[0-9][ -]?){12,18}[0-9]\b", "[redacted:card]", luhn=True),
)


def _passes_luhn(text: str) -> bool:
    digits = [int(c) for c in text if c.isdigit()]
    if not 13 <= len(digits) <= 19:
        return False
    total = 0
    for i, d in enumerate(reversed(digits)):
        if i % 2 == 1:
            d *= 2
            if d > 9:
                d -= 9
        total += d
    return total % 10 == 0


def _apply(rule: Rule, text: str) -> str:
    def replace(match: re.Match[str]) -> str:
        if rule.luhn and not _passes_luhn(match.group(0)):
            return match.group(0)
        kept = "".join(match.group(i) or "" for i in range(1, rule.keep + 1))
        return kept + rule.label

    return rule.pattern.sub(replace, text)


def scrub_text(text: str, extra: Sequence[Scrubber] = ()) -> str:
    """Return `text` with every rule in `RULES` applied in order, then each function in `extra`."""
    for rule in RULES:
        text = _apply(rule, text)
    for fn in extra:
        text = fn(text)
    return text


def scrub_value(value: Any, extra: Sequence[Scrubber] = ()) -> Any:
    """Scrub every string inside a JSON-like value (dicts, lists, strings). Keys are left alone."""
    if isinstance(value, str):
        return scrub_text(value, extra)
    if isinstance(value, dict):
        return {k: scrub_value(v, extra) for k, v in value.items()}
    if isinstance(value, list):
        return [scrub_value(v, extra) for v in value]
    return value


def as_scrubbers(option: bool | Scrubber | Iterable[Scrubber]) -> tuple[bool, tuple[Scrubber, ...]]:
    """Read `scrub=`: `True`, `False`, one function or several. Functions imply `True`."""
    if isinstance(option, bool):
        return option, ()
    if callable(option):
        return True, (option,)
    return True, tuple(option)
