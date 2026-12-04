/**
 * Mask secrets and personal data in prompts and answers before they leave the process.
 *
 * The rules live in one ordered table so they are easy to read, review and extend. The Python SDK
 * (`modelsure.sdk.scrub`) has the same table, and both are checked against the shared vectors in
 * `sdk/test-vectors/scrub.json`, so a request is masked the same way whichever SDK sent it.
 *
 * | Rule                | Masks                                           | Becomes                  |
 * |---------------------|-------------------------------------------------|--------------------------|
 * | `private-key`       | PEM private key blocks                          | `[redacted:private-key]` |
 * | `jwt`               | JSON web tokens (`eyJ….eyJ….…`)                 | `[redacted:token]`       |
 * | `bearer`            | `Bearer <token>`, keeping the word `Bearer`     | `[redacted:token]`       |
 * | `provider-key`      | `sk-…` keys (OpenAI, Anthropic and others)      | `[redacted:key]`         |
 * | `stripe-key`        | `sk_live_…`, `rk_test_…`, `pk_…`                | `[redacted:key]`         |
 * | `aws-access-key`    | `AKIA…` and `ASIA…` access key ids              | `[redacted:key]`         |
 * | `github-token`      | `ghp_…`, `gho_…`, `github_pat_…`                | `[redacted:key]`         |
 * | `slack-token`       | `xoxb-…` and other Slack tokens                 | `[redacted:key]`         |
 * | `google-api-key`    | `AIza…` keys                                    | `[redacted:key]`         |
 * | `secret-assignment` | the value in `password=…`, `"api_key": "…"`     | `[redacted:secret]`      |
 * | `email`             | email addresses                                 | `[redacted:email]`       |
 * | `card-number`       | 13 to 19 digit numbers that pass the Luhn check | `[redacted:card]`        |
 *
 * Masking is idempotent: scrubbing scrubbed text changes nothing. Pass your own functions to
 * `init({ scrub })` to mask more; they run after these rules on every string.
 */

/** A function that masks more text. It receives a string and returns it masked. */
export type Scrubber = (text: string) => string;

interface Rule {
  name: string;
  pattern: RegExp;
  label: string;
  /** How many leading capture groups of the match stay before the label. */
  keep?: number;
  luhn?: boolean;
}

export const RULES: readonly Rule[] = [
  {
    name: "private-key",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    label: "[redacted:private-key]",
  },
  {
    name: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
    label: "[redacted:token]",
  },
  { name: "bearer", pattern: /\b(bearer[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi, label: "[redacted:token]", keep: 1 },
  { name: "provider-key", pattern: /\bsk-[A-Za-z0-9_-]{20,}/g, label: "[redacted:key]" },
  { name: "stripe-key", pattern: /\b[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}/g, label: "[redacted:key]" },
  { name: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, label: "[redacted:key]" },
  {
    name: "github-token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g,
    label: "[redacted:key]",
  },
  { name: "slack-token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, label: "[redacted:key]" },
  { name: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}/g, label: "[redacted:key]" },
  {
    name: "secret-assignment",
    pattern: new RegExp(
      "(?<![A-Za-z0-9])" +
        "(api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token" +
        "|access[_-]?key|secret|password|passwd|pwd|token)" +
        "([\"']?[ \\t]*[:=][ \\t]*[\"']?)" +
        "[^ \\t\\r\\n\"',;&\\[][^ \\t\\r\\n\"',;&]{5,}",
      "gi",
    ),
    label: "[redacted:secret]",
    keep: 2,
  },
  {
    name: "email",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
    label: "[redacted:email]",
  },
  { name: "card-number", pattern: /\b(?:[0-9][ -]?){12,18}[0-9]\b/g, label: "[redacted:card]", luhn: true },
];

function passesLuhn(text: string): boolean {
  const digits = text.replace(/[^0-9]/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let total = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    total += d;
  }
  return total % 10 === 0;
}

function apply(rule: Rule, text: string): string {
  return text.replace(rule.pattern, (match: string, ...groups: unknown[]) => {
    if (rule.luhn && !passesLuhn(match)) return match;
    let kept = "";
    for (let i = 0; i < (rule.keep ?? 0); i++) {
      const group = groups[i];
      kept += typeof group === "string" ? group : "";
    }
    return kept + rule.label;
  });
}

/** `text` with every rule in `RULES` applied in order, then each function in `extra`. */
export function scrubText(text: string, extra: readonly Scrubber[] = []): string {
  let out = text;
  for (const rule of RULES) out = apply(rule, out);
  for (const fn of extra) out = fn(out);
  return out;
}

/** Scrub every string inside a JSON-like value. Object keys are left alone. */
export function scrubValue(value: unknown, extra: readonly Scrubber[] = []): unknown {
  if (typeof value === "string") return scrubText(value, extra);
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, extra));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubValue(v, extra);
    return out;
  }
  return value;
}
