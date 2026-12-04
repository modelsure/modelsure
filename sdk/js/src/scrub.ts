/**
 * Mask secrets and personal data in prompts and answers before they leave the process.
 *
 * The rules live in one ordered table, `RULES`, copied rule for rule from the Python SDK
 * (`modelsure.sdk.scrub`), which the ModelSure server also uses before anything is written. All
 * three are checked against the shared vectors in `sdk/test-vectors/scrub.json`, so a request is
 * masked the same way whichever lane it came by. The patterns keep Python's ASCII semantics: no
 * `u` flag, so `\b` and `\w` mean ASCII letters, digits and underscore, and case-insensitive rules
 * fold ASCII letters only.
 *
 * Secrets are always masked. The other categories are on by default and can be chosen with
 * `init({ scrubCategories })`:
 *
 * | Category         | Rule                | Masks                                                     | Becomes                    |
 * |------------------|---------------------|-----------------------------------------------------------|----------------------------|
 * | `secrets`        | `private-key`       | PEM private key blocks                                    | `[redacted:private-key]`   |
 * |                  | `jwt`               | JSON web tokens (`eyJ….eyJ….…`)                           | `[redacted:token]`         |
 * |                  | `bearer`            | `Bearer <token>`, keeping the word `Bearer`               | `[redacted:token]`         |
 * |                  | `provider-key`      | `sk-…` keys (OpenAI, Anthropic, OpenRouter and others)    | `[redacted:key]`           |
 * |                  | `payment-key`       | `sk_live_…`, `rk_test_…`, `pk_…` (Stripe), `rzp_live_…`, `rzp_test_…` (Razorpay), `whsec_…` webhook secrets | `[redacted:key]` |
 * |                  | `aws-access-key`    | `AKIA…` and `ASIA…` access key ids                        | `[redacted:key]`           |
 * |                  | `github-token`      | `ghp_…`, `gho_…`, `github_pat_…`                          | `[redacted:key]`           |
 * |                  | `slack-token`       | `xoxb-…` and other Slack tokens                           | `[redacted:key]`           |
 * |                  | `google-api-key`    | `AIza…` keys                                              | `[redacted:key]`           |
 * |                  | `hugging-face-token`| `hf_…` tokens                                             | `[redacted:key]`           |
 * |                  | `modelsure-key`     | ModelSure keys (`msk_…`, `msi_…`)                         | `[redacted:key]`           |
 * |                  | `secret-assignment` | the value in `password=…`, `"api_key": "…"`, `key_secret=…`, `client_secret: …`, `aws_secret_access_key = …` | `[redacted:secret]` |
 * |                  | `one-time-code`     | the digits after `OTP`, `one-time password`, `verification code` | `[redacted:otp]`    |
 * | `payment`        | `bank-account`      | 9 to 18 digits after `account number`, `A/C no.`, `acct`  | `[redacted:bank-account]`  |
 * |                  | `card-security-code`| 3 or 4 digits after `CVV`, `CVC`, `CSC`                   | `[redacted:cvv]`           |
 * |                  | `card-expiry`       | `MM/YY` or `MM/YYYY` after `exp`, `expiry`, `expires`, `valid thru` | `[redacted:expiry]` |
 * |                  | `card-number`       | 13 to 19 digit numbers that pass the Luhn check           | `[redacted:card]`          |
 * |                  | `iban`              | IBANs that pass the mod-97 check                          | `[redacted:iban]`          |
 * |                  | `ifsc`              | Indian bank branch codes (`HDFC0001234`)                  | `[redacted:ifsc]`          |
 * |                  | `upi-id`            | UPI ids (`name@okhdfcbank`, `98xxxxxx10@ybl`)             | `[redacted:upi]`           |
 * | `government_ids` | `aadhaar`           | 12-digit Aadhaar numbers that pass the Verhoeff check     | `[redacted:aadhaar]`       |
 * |                  | `pan`               | Indian PAN (`ABCPE1234F`)                                 | `[redacted:pan]`           |
 * |                  | `us-ssn`            | US social security numbers written `123-45-6789`          | `[redacted:ssn]`           |
 * | `contact`        | `email`             | email addresses                                           | `[redacted:email]`         |
 * |                  | `phone`             | numbers written with a `+` country code, Indian mobiles (`98765 43210`), US numbers with separators (`(415) 555-0123`) | `[redacted:phone]` |
 * | `network`        | `ip-address`        | IPv4 addresses. Off by default                            | `[redacted:ip]`            |
 *
 * Not masked: names, postal addresses, dates of birth, passport, driving licence and voter ids,
 * national ids other than those above, phone numbers written without a country code outside India
 * and the US, and anything a rule above does not describe. Add your own rules for those.
 *
 * Masking is idempotent: scrubbing scrubbed text changes nothing. Pass your own functions to
 * `init({ scrub })` to mask more; they run after these rules on every string.
 */

/** A function that masks more text. It receives a string and returns it masked. */
export type Scrubber = (text: string) => string;

/** Every category. Secrets are always masked; the others can be chosen. */
export const CATEGORIES = ["secrets", "payment", "government_ids", "contact", "network"] as const;
/** The categories masked when none are chosen. */
export const DEFAULT_CATEGORIES: readonly string[] = ["secrets", "payment", "government_ids", "contact"];

type Check = "luhn" | "verhoeff" | "iban" | "phone";

export interface Rule {
  readonly name: string;
  readonly category: (typeof CATEGORIES)[number];
  readonly pattern: RegExp;
  readonly label: string;
  /** How many leading capture groups of the match stay before the label (the `Bearer ` in `Bearer <token>`). */
  readonly keep: number;
  /** A checksum the match must pass, or it is left as it is. `phone` means 8 to 15 digits. */
  readonly check?: Check;
}

function rule(
  name: string,
  category: Rule["category"],
  pattern: string,
  label: string,
  options: { keep?: number; ignoreCase?: boolean; check?: Check } = {},
): Rule {
  return {
    name,
    category,
    pattern: new RegExp(pattern, options.ignoreCase ? "gi" : "g"),
    label: `[redacted:${label}]`,
    keep: options.keep ?? 0,
    check: options.check,
  };
}

const NAME_BOUNDARY = String.raw`(?<![A-Za-z0-9])`;

// Order matters: specific shapes first, so a provider key is not half-eaten by a generic rule and
// an account number after "A/C no." is not taken for a card.
export const RULES: readonly Rule[] = [
  rule(
    "private-key",
    "secrets",
    String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----`,
    "private-key",
  ),
  rule("jwt", "secrets", String.raw`\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}`, "token"),
  rule("bearer", "secrets", String.raw`\b(bearer[ \t]+)[A-Za-z0-9._~+/=-]{8,}`, "token", { keep: 1, ignoreCase: true }),
  rule("provider-key", "secrets", String.raw`\bsk-[A-Za-z0-9_-]{20,}`, "key"),
  rule(
    "payment-key",
    "secrets",
    String.raw`\b(?:[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}|rzp_(?:live|test)_[A-Za-z0-9]{10,}` +
      String.raw`|whsec_[A-Za-z0-9+/=_-]{16,})`,
    "key",
  ),
  rule("aws-access-key", "secrets", String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`, "key"),
  rule("github-token", "secrets", String.raw`\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})`, "key"),
  rule("slack-token", "secrets", String.raw`\bxox[abposr]-[A-Za-z0-9-]{10,}`, "key"),
  rule("google-api-key", "secrets", String.raw`\bAIza[0-9A-Za-z_-]{35}`, "key"),
  rule("hugging-face-token", "secrets", String.raw`\bhf_[A-Za-z0-9]{30,}`, "key"),
  rule("modelsure-key", "secrets", String.raw`\bms[ki]_[a-z]{0,3}_?[A-Za-z0-9]{16,}`, "key"),
  rule(
    "secret-assignment",
    "secrets",
    NAME_BOUNDARY +
      String.raw`(api[_-]?key|apikey|secret[_-]?key|key[_-]?secret|client[_-]?secret` +
      String.raw`|webhook[_-]?secret|signing[_-]?secret|access[_-]?token|auth[_-]?token` +
      String.raw`|refresh[_-]?token|access[_-]?key|private[_-]?key|secret|password|passwd|passphrase` +
      String.raw`|pwd|token)` +
      String.raw`([\"']?[ \t]*[:=][ \t]*[\"']?)` +
      String.raw`[^ \t\r\n\"',;&\[][^ \t\r\n\"',;&]{5,}`,
    "secret",
    { keep: 2, ignoreCase: true },
  ),
  rule(
    "one-time-code",
    "secrets",
    String.raw`\b(otp|one[- ]time (?:password|passcode|code|pin)|verification code)` +
      String.raw`((?:[ \t]+(?:is|code))?[ \t]*[:=#-]?[ \t]*)[0-9]{4,8}\b`,
    "otp",
    { keep: 2, ignoreCase: true },
  ),
  rule(
    "bank-account",
    "payment",
    String.raw`\b((?:bank[ \t]+)?(?:account|a/c|acct|acc)\.?(?:[ \t]*(?:no\.?|number|num|#))?)` +
      String.raw`([ \t]*[:=#-]?[ \t]*)[0-9]{9,18}\b`,
    "bank-account",
    { keep: 2, ignoreCase: true },
  ),
  rule(
    "card-security-code",
    "payment",
    String.raw`\b(cvv2?|cvc2?|csc|card verification (?:code|value))([ \t]*(?:no\.?|code)?[ \t]*` +
      String.raw`[:=#-]?[ \t]*)[0-9]{3,4}\b`,
    "cvv",
    { keep: 2, ignoreCase: true },
  ),
  rule(
    "card-expiry",
    "payment",
    String.raw`\b(exp(?:iry|iration)?(?:[ \t]+date)?|expires|valid[ \t]+(?:thru|through|till|until))` +
      String.raw`([ \t]*(?:on)?[ \t]*[:=-]?[ \t]*)(?:0[1-9]|1[0-2])[ \t]?[/-][ \t]?(?:20[0-9]{2}|[0-9]{2})` +
      String.raw`\b`,
    "expiry",
    { keep: 2, ignoreCase: true },
  ),
  rule("email", "contact", String.raw`\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b`, "email"),
  rule(
    "upi-id",
    "payment",
    String.raw`(?<![A-Za-z0-9._%+-])[A-Za-z0-9][A-Za-z0-9._-]{1,255}@[A-Za-z][A-Za-z0-9]{1,63}` +
      String.raw`(?![A-Za-z0-9.@-])`,
    "upi",
  ),
  rule("card-number", "payment", String.raw`\b(?:[0-9][ -]?){12,18}[0-9]\b`, "card", { check: "luhn" }),
  rule("iban", "payment", String.raw`\b[A-Z]{2}[0-9]{2}(?:[ ]?[A-Z0-9]){11,30}\b`, "iban", { check: "iban" }),
  rule("ifsc", "payment", String.raw`\b[A-Z]{4}0[A-Z0-9]{6}\b`, "ifsc"),
  rule("aadhaar", "government_ids", String.raw`\b[2-9][0-9]{3}[ -]?[0-9]{4}[ -]?[0-9]{4}\b`, "aadhaar", {
    check: "verhoeff",
  }),
  rule("pan", "government_ids", String.raw`\b[A-Z]{3}[ABCFGHJLPT][A-Z][0-9]{4}[A-Z]\b`, "pan"),
  rule("us-ssn", "government_ids", String.raw`\b(?!000|666|9[0-9]{2})[0-9]{3}-(?!00)[0-9]{2}-(?!0000)[0-9]{4}\b`, "ssn"),
  rule(
    "phone",
    "contact",
    String.raw`(?<![\w+])(?:\+[1-9][0-9]{0,2}[ .-]?(?:\(?[0-9]{1,5}\)?[ .-]?){1,4}[0-9]{2,5}` +
      String.raw`|[6-9][0-9]{4}[ -]?[0-9]{5}|\(?[2-9][0-9]{2}\)?[ .-][0-9]{3}[ .-][0-9]{4})(?![\w])`,
    "phone",
    { check: "phone" },
  ),
  rule(
    "ip-address",
    "network",
    String.raw`\b(?:(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\b`,
    "ip",
  ),
];

const digits = (text: string): number[] => Array.from(text.replace(/[^0-9]/g, ""), Number);

function luhn(text: string): boolean {
  const ds = digits(text);
  if (ds.length < 13 || ds.length > 19) return false;
  let total = 0;
  ds.reverse().forEach((d, i) => {
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    total += d;
  });
  return total % 10 === 0;
}

const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

function verhoeff(text: string): boolean {
  let check = 0;
  digits(text)
    .reverse()
    .forEach((d, i) => {
      check = VERHOEFF_D[check]?.[VERHOEFF_P[i % 8]?.[d] ?? 0] ?? 0;
    });
  return check === 0;
}

function iban(text: string): boolean {
  const compact = text.replace(/ /g, "");
  if (compact.length < 15 || compact.length > 34) return false;
  // Mod 97 of the rearranged number, a few digits at a time so it stays within a double.
  let remainder = 0;
  for (const c of compact.slice(4) + compact.slice(0, 4)) {
    for (const d of parseInt(c, 36).toString()) remainder = (remainder * 10 + Number(d)) % 97;
  }
  return remainder === 1;
}

const CHECKS: Readonly<Record<Check, (text: string) => boolean>> = {
  luhn,
  verhoeff,
  iban,
  phone: (text) => {
    const n = digits(text).length;
    return n >= 8 && n <= 15;
  },
};

/**
 * The rules for the chosen categories (default: `DEFAULT_CATEGORIES`). Secrets always. Throws an
 * `Error` naming the valid categories for one it does not know.
 */
export function rulesFor(categories?: readonly string[]): readonly Rule[] {
  const chosen = new Set([...(categories ?? DEFAULT_CATEGORIES), "secrets"]);
  const unknown = [...chosen].filter((c) => !(CATEGORIES as readonly string[]).includes(c)).sort();
  if (unknown.length) {
    throw new Error(`Unknown masking category "${unknown[0]}". Use any of: ${CATEGORIES.join(", ")}.`);
  }
  return RULES.filter((r) => chosen.has(r.category));
}

/** The rules used when no categories are chosen. */
export const DEFAULT_RULES = rulesFor();

function apply(rule: Rule, text: string): string {
  return text.replace(rule.pattern, (match: string, ...groups: unknown[]) => {
    if (rule.check && !CHECKS[rule.check](match)) return match;
    let kept = "";
    for (let i = 0; i < rule.keep; i++) {
      const group = groups[i];
      kept += typeof group === "string" ? group : "";
    }
    return kept + rule.label;
  });
}

/** `text` with every rule applied in order (default: the default categories), then each function in `extra`. */
export function scrubText(
  text: string,
  extra: readonly Scrubber[] = [],
  rules: readonly Rule[] = DEFAULT_RULES,
): string {
  let out = text;
  for (const r of rules) out = apply(r, out);
  for (const fn of extra) out = fn(out);
  return out;
}

/** Scrub every string inside a JSON-like value. Object keys are left alone. */
export function scrubValue(
  value: unknown,
  extra: readonly Scrubber[] = [],
  rules: readonly Rule[] = DEFAULT_RULES,
): unknown {
  if (typeof value === "string") return scrubText(value, extra, rules);
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, extra, rules));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubValue(v, extra, rules);
    return out;
  }
  return value;
}
