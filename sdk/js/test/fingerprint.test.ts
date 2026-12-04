// Every call carries the workload fingerprint the server would compute, and never the text it came from.

import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { promptFingerprint, sha256Hex, systemPrompt, textOf, toolNames } from "../src/fingerprint.js";
import { wrap } from "../src/index.js";
import { claudeClient, openaiClient, sent, start, useServers } from "./helpers.js";

const { vectors } = JSON.parse(readFileSync(new URL("../../test-vectors/fingerprint.json", import.meta.url), "utf8")) as {
  vectors: { name: string; system: string; tools: string[]; expected: string }[];
};

describe("shared vectors", () => {
  it.each(vectors.map((v) => [v.name, v] as const))("%s", (_, vector) => {
    expect(promptFingerprint(vector.system, vector.tools)).toBe(vector.expected);
  });
});

describe("SHA-256", () => {
  it("matches node:crypto at every padding boundary and beyond", () => {
    for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 1_000, 100_003]) {
      const bytes = new Uint8Array(randomBytes(length));
      expect(sha256Hex(bytes), `${length} bytes`).toBe(createHash("sha256").update(bytes).digest("hex"));
    }
  });
});

describe("the prompt text", () => {
  it("flattens content parts as the server does", () => {
    expect(
      textOf([
        { type: "text", text: "Read " },
        { type: "image_url", image_url: { url: "https://example.com/a.png" } },
        { type: "input_text", text: " and " },
        { type: "document", source: {} },
        { type: "thinking" },
        "!",
      ]),
    ).toBe("Read [image] and [file][thinking]!");
    expect(textOf({ text: "block" })).toBe("block");
    expect(textOf(undefined)).toBe("");
  });

  it("joins every system and developer message with a blank line", () => {
    const messages = [
      { role: "system", content: "Be brief." },
      { role: "user", content: "Hi" },
      { role: "developer", content: [{ type: "input_text", text: "Answer in French." }] },
    ];
    expect(systemPrompt(messages)).toBe("Be brief.\n\nAnswer in French.");
  });

  it("names tools in OpenAI, flat and Gemini shapes", () => {
    expect(
      toolNames([
        { type: "function", function: { name: "lookup_order" } },
        { name: "cancel_order" },
        { functionDeclarations: [{ name: "search" }, { name: "refund" }] },
        { googleSearch: {} },
      ]),
    ).toEqual(["lookup_order", "cancel_order", "search", "refund"]);
  });
});

describe("on the wire", () => {
  const servers = useServers();
  const system = "You help Halden customers with their orders.";
  const tools = ["lookup_order", "cancel_order"].map((name) => ({ type: "function" as const, function: { name } }));

  it("is sent with every call, also without the body, and marks it sampled at the edge", async () => {
    start(servers, { sample: 0 });
    await wrap(openaiClient(servers)).chat.completions.create({
      model: "gpt-test",
      messages: [
        { role: "system", content: system },
        { role: "user", content: "Where is order 42?" },
      ],
      tools,
    });
    const [request] = await sent(servers);
    expect(request?.metadata_only).toBe(true);
    expect(request?.fingerprint).toBe("c88b206e1cadf57d");
    expect(request?.edge_sampled).toBe(true);
    expect(JSON.stringify(servers.ingest.batches)).not.toContain("Halden");
  });

  it("is the same for Anthropic's system field and an OpenAI system message", async () => {
    start(servers);
    await wrap(claudeClient(servers)).messages.create({
      model: "claude-test",
      max_tokens: 10,
      system: [{ type: "text", text: system }],
      messages: [{ role: "user", content: "Hi" }],
      tools: tools.map((t) => ({ name: t.function.name, input_schema: { type: "object" as const } })),
    });
    const [request] = await sent(servers);
    expect(request?.fingerprint).toBe("c88b206e1cadf57d");
  });

  it("keys the daily cap per workload: the name if there is one, else the fingerprint", async () => {
    const rt = start(servers);
    const keep = vi.spyOn(rt.sampler, "keep");
    const openai = wrap(openaiClient(servers));
    const ask = (prompt: string, workload?: string) =>
      openai.chat.completions.create({
        model: "gpt-test",
        messages: [
          { role: "system", content: prompt },
          { role: "user", content: "Hi" },
        ],
        metadata: workload ? { workload } : undefined,
      });
    await ask("You sort tickets. Today is 2026-12-05.");
    await ask("You sort tickets. Today is 2026-12-06.");
    await ask("You write haiku.");
    await ask("You write haiku.", "poetry");
    const requests = await sent(servers);
    const [sorting, , haiku] = requests.map((r) => r.fingerprint);
    expect(sorting).toBe(requests[1]?.fingerprint);
    expect(keep.mock.calls.map(([key]) => key)).toEqual([`fp:${sorting}`, `fp:${sorting}`, `fp:${haiku}`, "poetry"]);
    expect(requests[3]?.fingerprint).toBe(haiku);
  });
});
