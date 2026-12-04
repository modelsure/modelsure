// Secrets and personal data are masked the same way in both SDKs and the server (shared vectors).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { init, shutdown } from "../src/index.js";
import { CATEGORIES, DEFAULT_RULES, RULES, rulesFor, scrubText, scrubValue } from "../src/scrub.js";

interface Vector {
  name: string;
  input: string;
  expected: string;
  categories?: string[];
}

const { vectors } = JSON.parse(readFileSync(new URL("../../test-vectors/scrub.json", import.meta.url), "utf8")) as {
  vectors: Vector[];
};
const cases = vectors.map((v) => [v.name, v] as const);
const masked = (v: Vector, text = v.input) => scrubText(text, [], v.categories ? rulesFor(v.categories) : undefined);

describe("shared vectors", () => {
  it.each(cases)("%s", (_, vector) => {
    expect(masked(vector)).toBe(vector.expected);
  });

  it.each(cases)("%s, scrubbed twice, does not change", (_, vector) => {
    const once = masked(vector);
    expect(masked(vector, once)).toBe(once);
  });
});

describe("categories", () => {
  it("mask everything but network addresses by default", () => {
    expect(new Set(DEFAULT_RULES.map((r) => r.category))).toEqual(new Set(["secrets", "payment", "government_ids", "contact"]));
    expect(scrubText("from 10.0.0.12")).toBe("from 10.0.0.12");
  });

  it("always include secrets", () => {
    expect(rulesFor([]).map((r) => r.category)).toEqual(RULES.filter((r) => r.category === "secrets").map((r) => r.category));
  });

  it("refuse an unknown category, naming the ones there are", () => {
    expect(() => rulesFor(["contacts"])).toThrow(`Unknown masking category "contacts". Use any of: ${CATEGORIES.join(", ")}.`);
  });

  it("are chosen with init({ scrubCategories })", async () => {
    expect(() => init({ scrubCategories: ["phones"], instrumentClients: false })).toThrow(/Use any of: secrets, payment/);
    const rt = init({ scrubCategories: ["network"], instrumentClients: false });
    expect(rt?.settings.scrubRules.map((r) => r.category)).toEqual(
      RULES.filter((r) => r.category === "secrets" || r.category === "network").map((r) => r.category),
    );
    await shutdown(100);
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

  it("reads \\b and \\w as ASCII, as Python's re.ASCII does", () => {
    // "é" is not a word character, so the address after it still starts at a word boundary.
    expect(scrubText("éada@example.com")).toBe("é[redacted:email]");
    // A capital I with a dot does not fold to "i" in a case-insensitive rule.
    expect(scrubText("PASSWORD=hunter2hunter")).toBe("PASSWORD=[redacted:secret]");
    expect(scrubText("PASSWORİ=hunter2hunter")).toBe("PASSWORİ=hunter2hunter");
  });
});
