"""Mask secrets and personal data in prompts and answers.

The rules live in one ordered table, `RULES`, used three times: by the Python SDK before a call
leaves the app, by the ModelSure server before anything is written (`modelsure.ingest.masking`,
which writes `<EMAIL_1>`-style placeholders instead of labels), and, copied rule for rule, by the
TypeScript SDK (`sdk/js/src/scrub.ts`). All three are checked against the shared vectors in
`sdk/test-vectors/scrub.json`, so a request is masked the same way whichever lane it came by.

Secrets are always masked; the other categories are on by default except `network`. Each rule
writes its label (`[redacted:key]`) in place of the value; the server writes `<KEY_1>` instead.

secrets
  private-key          PEM private key blocks                                  private-key
  jwt                  JSON web tokens (`eyJ….eyJ….…`)                          token
  bearer               the token after `Bearer `                               token
  provider-key         `sk-…` keys (OpenAI, Anthropic, OpenRouter and others)  key
  payment-key          `sk_live_…`, `rk_test_…`, `pk_…` (Stripe), `rzp_live_…`,
                       `rzp_test_…` (Razorpay), `whsec_…` webhook secrets      key
  aws-access-key       `AKIA…` and `ASIA…` access key ids                      key
  github-token         `ghp_…`, `gho_…`, `github_pat_…`                        key
  slack-token          `xoxb-…` and other Slack tokens                         key
  google-api-key       `AIza…` keys                                            key
  hugging-face-token   `hf_…` tokens                                           key
  modelsure-key        ModelSure keys (`msk_…`, `msi_…`)                       key
  secret-assignment    the value in `password=…`, `"api_key": "…"`,
                       `key_secret=…`, `client_secret: …`, `token=…`           secret
  one-time-code        4 to 8 digits after `OTP`, `one-time password`,
                       `verification code`                                     otp
payment
  bank-account         9 to 18 digits after `account number`, `A/C no.`        bank-account
  card-security-code   3 or 4 digits after `CVV`, `CVC`, `CSC`                 cvv
  card-expiry          `MM/YY` or `MM/YYYY` after `exp`, `expiry`, `expires`,
                       `valid thru`                                            expiry
  card-number          13 to 19 digits that pass the Luhn check                card
  upi-id               UPI ids (`name@okhdfcbank`, `98xxxxxx10@ybl`)           upi
  iban                 IBANs that pass the mod-97 check                        iban
  ifsc                 Indian bank branch codes (`HDFC0001234`)                ifsc
government_ids
  aadhaar              12 digits that pass the Verhoeff check                  aadhaar
  pan                  Indian PAN (`ABCPE1234F`)                               pan
  us-ssn               US social security numbers written `123-45-6789`        ssn
contact
  email                email addresses                                         email
  phone                numbers with a `+` country code, Indian mobiles
                       (`98765 43210`), US numbers with separators             phone
network (off by default)
  ip-address           IPv4 addresses                                          ip

Not masked: names, postal addresses, dates of birth, passport, driving licence and voter ids,
national ids other than those above, phone numbers written without a country code outside India
and the US, and anything a rule above does not describe. Add your own rules for those.

Masking is idempotent: scrubbing scrubbed text changes nothing.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Collection, Iterable, Sequence
from dataclasses import dataclass
from typing import Any

Scrubber = Callable[[str], str]

#: Every category. Secrets are always masked; the others can be chosen.
CATEGORIES = ("secrets", "payment", "government_ids", "contact", "network")
#: The categories masked when none are chosen.
DEFAULT_CATEGORIES = ("secrets", "payment", "government_ids", "contact")

_NAME_BOUNDARY = r"(?<![A-Za-z0-9])"


@dataclass(frozen=True)
class Rule:
    """One masking rule.

    `keep` is how many leading groups of the match stay before the label (the `Bearer ` in
    `Bearer <token>`). `check` names a checksum the match must pass: `luhn`, `verhoeff`,
    `iban` or `phone` (8 to 15 digits).
    """

    name: str
    category: str
    pattern: re.Pattern[str]
    label: str
    keep: int = 0
    check: str | None = None

    @property
    def kind(self) -> str:
        """The label's word, used by the server for placeholders: `private-key` → `PRIVATE_KEY`."""
        return self.label.removeprefix("[redacted:").removesuffix("]").upper().replace("-", "_")


def _rule(
    name: str,
    category: str,
    pattern: str,
    label: str,
    *,
    keep: int = 0,
    ignore_case: bool = False,
    check: str | None = None,
) -> Rule:
    flags = re.ASCII | (re.IGNORECASE if ignore_case else 0)
    return Rule(name, category, re.compile(pattern, flags), f"[redacted:{label}]", keep, check)


# Order matters: specific shapes first, so a provider key is not half-eaten by a generic rule and
# an account number after "A/C no." is not taken for a card.
RULES: tuple[Rule, ...] = (
    _rule(
        "private-key",
        "secrets",
        r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----",
        "private-key",
    ),
    _rule(
        "jwt",
        "secrets",
        r"\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}",
        "token",
    ),
    _rule(
        "bearer",
        "secrets",
        r"\b(bearer[ \t]+)[A-Za-z0-9._~+/=-]{8,}",
        "token",
        keep=1,
        ignore_case=True,
    ),
    _rule("provider-key", "secrets", r"\bsk-[A-Za-z0-9_-]{20,}", "key"),
    _rule(
        "payment-key",
        "secrets",
        r"\b(?:[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}|rzp_(?:live|test)_[A-Za-z0-9]{10,}"
        r"|whsec_[A-Za-z0-9+/=_-]{16,})",
        "key",
    ),
    _rule("aws-access-key", "secrets", r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b", "key"),
    _rule(
        "github-token",
        "secrets",
        r"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})",
        "key",
    ),
    _rule("slack-token", "secrets", r"\bxox[abposr]-[A-Za-z0-9-]{10,}", "key"),
    _rule("google-api-key", "secrets", r"\bAIza[0-9A-Za-z_-]{35}", "key"),
    _rule("hugging-face-token", "secrets", r"\bhf_[A-Za-z0-9]{30,}", "key"),
    _rule("modelsure-key", "secrets", r"\bms[ki]_[a-z]{0,3}_?[A-Za-z0-9]{16,}", "key"),
    _rule(
        "secret-assignment",
        "secrets",
        _NAME_BOUNDARY + r"(api[_-]?key|apikey|secret[_-]?key|key[_-]?secret|client[_-]?secret"
        r"|webhook[_-]?secret|signing[_-]?secret|access[_-]?token|auth[_-]?token"
        r"|refresh[_-]?token|access[_-]?key|private[_-]?key|secret|password|passwd|passphrase"
        r"|pwd|token)"
        r"([\"']?[ \t]*[:=][ \t]*[\"']?)"
        r"[^ \t\r\n\"',;&\[][^ \t\r\n\"',;&]{5,}",
        "secret",
        keep=2,
        ignore_case=True,
    ),
    _rule(
        "one-time-code",
        "secrets",
        r"\b(otp|one[- ]time (?:password|passcode|code|pin)|verification code)"
        r"((?:[ \t]+(?:is|code))?[ \t]*[:=#-]?[ \t]*)[0-9]{4,8}\b",
        "otp",
        keep=2,
        ignore_case=True,
    ),
    _rule(
        "bank-account",
        "payment",
        r"\b((?:bank[ \t]+)?(?:account|a/c|acct|acc)\.?(?:[ \t]*(?:no\.?|number|num|#))?)"
        r"([ \t]*[:=#-]?[ \t]*)[0-9]{9,18}\b",
        "bank-account",
        keep=2,
        ignore_case=True,
    ),
    _rule(
        "card-security-code",
        "payment",
        r"\b(cvv2?|cvc2?|csc|card verification (?:code|value))([ \t]*(?:no\.?|code)?[ \t]*"
        r"[:=#-]?[ \t]*)[0-9]{3,4}\b",
        "cvv",
        keep=2,
        ignore_case=True,
    ),
    _rule(
        "card-expiry",
        "payment",
        r"\b(exp(?:iry|iration)?(?:[ \t]+date)?|expires|valid[ \t]+(?:thru|through|till|until))"
        r"([ \t]*(?:on)?[ \t]*[:=-]?[ \t]*)(?:0[1-9]|1[0-2])[ \t]?[/-][ \t]?(?:20[0-9]{2}|[0-9]{2})"
        r"\b",
        "expiry",
        keep=2,
        ignore_case=True,
    ),
    _rule(
        "email",
        "contact",
        r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b",
        "email",
    ),
    _rule(
        "upi-id",
        "payment",
        r"(?<![A-Za-z0-9._%+-])[A-Za-z0-9][A-Za-z0-9._-]{1,255}@[A-Za-z][A-Za-z0-9]{1,63}"
        r"(?![A-Za-z0-9.@-])",
        "upi",
    ),
    _rule("card-number", "payment", r"\b(?:[0-9][ -]?){12,18}[0-9]\b", "card", check="luhn"),
    _rule("iban", "payment", r"\b[A-Z]{2}[0-9]{2}(?:[ ]?[A-Z0-9]){11,30}\b", "iban", check="iban"),
    _rule("ifsc", "payment", r"\b[A-Z]{4}0[A-Z0-9]{6}\b", "ifsc"),
    _rule(
        "aadhaar",
        "government_ids",
        r"\b[2-9][0-9]{3}[ -]?[0-9]{4}[ -]?[0-9]{4}\b",
        "aadhaar",
        check="verhoeff",
    ),
    _rule("pan", "government_ids", r"\b[A-Z]{3}[ABCFGHJLPT][A-Z][0-9]{4}[A-Z]\b", "pan"),
    _rule(
        "us-ssn",
        "government_ids",
        r"\b(?!000|666|9[0-9]{2})[0-9]{3}-(?!00)[0-9]{2}-(?!0000)[0-9]{4}\b",
        "ssn",
    ),
    _rule(
        "phone",
        "contact",
        r"(?<![\w+])(?:\+[1-9][0-9]{0,2}[ .-]?(?:\(?[0-9]{1,5}\)?[ .-]?){1,4}[0-9]{2,5}"
        r"|[6-9][0-9]{4}[ -]?[0-9]{5}|\(?[2-9][0-9]{2}\)?[ .-][0-9]{3}[ .-][0-9]{4})(?![\w])",
        "phone",
        check="phone",
    ),
    _rule(
        "ip-address",
        "network",
        r"\b(?:(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\b",
        "ip",
    ),
)


def _digits(text: str) -> list[int]:
    return [int(c) for c in text if c.isdigit()]


def _luhn(text: str) -> bool:
    digits = _digits(text)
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


_VERHOEFF_D = (
    (0, 1, 2, 3, 4, 5, 6, 7, 8, 9),
    (1, 2, 3, 4, 0, 6, 7, 8, 9, 5),
    (2, 3, 4, 0, 1, 7, 8, 9, 5, 6),
    (3, 4, 0, 1, 2, 8, 9, 5, 6, 7),
    (4, 0, 1, 2, 3, 9, 5, 6, 7, 8),
    (5, 9, 8, 7, 6, 0, 4, 3, 2, 1),
    (6, 5, 9, 8, 7, 1, 0, 4, 3, 2),
    (7, 6, 5, 9, 8, 2, 1, 0, 4, 3),
    (8, 7, 6, 5, 9, 3, 2, 1, 0, 4),
    (9, 8, 7, 6, 5, 4, 3, 2, 1, 0),
)
_VERHOEFF_P = (
    (0, 1, 2, 3, 4, 5, 6, 7, 8, 9),
    (1, 5, 7, 6, 2, 8, 3, 0, 9, 4),
    (5, 8, 0, 3, 7, 9, 6, 1, 4, 2),
    (8, 9, 1, 6, 0, 4, 3, 5, 2, 7),
    (9, 4, 5, 3, 1, 2, 6, 8, 7, 0),
    (4, 2, 8, 6, 5, 7, 3, 9, 0, 1),
    (2, 7, 9, 3, 8, 0, 6, 4, 1, 5),
    (7, 0, 4, 6, 9, 1, 3, 2, 5, 8),
)


def _verhoeff(text: str) -> bool:
    check = 0
    for i, d in enumerate(reversed(_digits(text))):
        check = _VERHOEFF_D[check][_VERHOEFF_P[i % 8][d]]
    return check == 0


def _iban(text: str) -> bool:
    compact = text.replace(" ", "")
    if not 15 <= len(compact) <= 34:
        return False
    moved = compact[4:] + compact[:4]
    number = "".join(str(int(c, 36)) for c in moved)
    return int(number) % 97 == 1


def _phone(text: str) -> bool:
    return 8 <= len(_digits(text)) <= 15


CHECKS: dict[str, Callable[[str], bool]] = {
    "luhn": _luhn,
    "verhoeff": _verhoeff,
    "iban": _iban,
    "phone": _phone,
}


def rules_for(categories: Collection[str] | None = None) -> tuple[Rule, ...]:
    """The rules for the chosen categories (default: `DEFAULT_CATEGORIES`). Secrets always."""
    chosen = set(DEFAULT_CATEGORIES if categories is None else categories) | {"secrets"}
    unknown = chosen - set(CATEGORIES)
    if unknown:
        raise ValueError(
            f"Unknown masking category {sorted(unknown)[0]!r}. Use any of: {', '.join(CATEGORIES)}."
        )
    return tuple(rule for rule in RULES if rule.category in chosen)


def apply_rule(rule: Rule, text: str, label: Callable[[str], str] | None = None) -> str:
    """Apply one rule. `label` turns the masked value into its replacement (default: the label)."""

    def replace(match: re.Match[str]) -> str:
        if rule.check and not CHECKS[rule.check](match.group(0)):
            return match.group(0)
        kept = "".join(match.group(i) or "" for i in range(1, rule.keep + 1))
        secret = match.group(0)[len(kept) :]
        return kept + (label(secret) if label else rule.label)

    return rule.pattern.sub(replace, text)


def scrub_text(
    text: str, extra: Sequence[Scrubber] = (), rules: Sequence[Rule] | None = None
) -> str:
    """Return `text` with every rule applied in order (default: the default categories), then
    each function in `extra`."""
    for rule in RULES_DEFAULT if rules is None else rules:
        text = apply_rule(rule, text)
    for fn in extra:
        text = fn(text)
    return text


def scrub_value(
    value: Any, extra: Sequence[Scrubber] = (), rules: Sequence[Rule] | None = None
) -> Any:
    """Scrub every string inside a JSON-like value (dicts, lists, strings). Keys are left alone."""
    if isinstance(value, str):
        return scrub_text(value, extra, rules)
    if isinstance(value, dict):
        return {k: scrub_value(v, extra, rules) for k, v in value.items()}
    if isinstance(value, list):
        return [scrub_value(v, extra, rules) for v in value]
    return value


def as_scrubbers(option: bool | Scrubber | Iterable[Scrubber]) -> tuple[bool, tuple[Scrubber, ...]]:
    """Read `scrub=`: `True`, `False`, one function or several. Functions imply `True`."""
    if isinstance(option, bool):
        return option, ()
    if callable(option):
        return True, (option,)
    return True, tuple(option)


RULES_DEFAULT = rules_for()
