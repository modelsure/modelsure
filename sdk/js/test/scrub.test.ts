// Secrets and personal data are masked the same way in both SDKs (shared vectors).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { RULES, scrubText, scrubValue } from "../src/scrub.js";

const { vectors } = JSON.parse(
  readFileSync(new URL("../../test-vectors/scrub.json", import.meta.url), "utf8"),
) as { vectors: { name: string; input: string; expected: string }[] };

describe("shared vectors", () => {
  it.each(vectors.map((v) => [v.name, v] as const))("%s", (_, vector) => {
    expect(scrubText(vector.input)).toBe(vector.expected);
  });

  it.each(vectors.map((v) => [v.name, v] as const))("%s, scrubbed twice, does not change", (_, vector) => {
    const once = scrubText(vector.input);
    expect(scrubText(once)).toBe(once);
  });
});

describe("scrubbing", () => {
  it("has uniquely named rules", () => {
    expect(new Set(RULES.map((r) => r.name)).size).toBe(RULES.length);
  });

  it("scrubs nested values and keeps keys", () => {
    expect(
      scrubValue({ messages: [{ role: "user", content: "mail me at ada@example.com" }], count: 3, flag: null }),
    ).toEqual({ messages: [{ role: "user", content: "mail me at [redacted:email]" }], count: 3, flag: null });
  });

  it("runs custom scrubbers after the built-in rules", () => {
    const maskOrderIds = (text: string) => text.replace("ORD-12345", "[redacted:order]");
    expect(scrubText("ORD-12345 for ada@example.com", [maskOrderIds])).toBe("[redacted:order] for [redacted:email]");
  });
});
