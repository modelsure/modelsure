// What leaves the process: sampled bodies, metadata for the rest, size limits, and settings.

import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { init, ModelSureSpanProcessor, VERSION, wrap } from "../src/index.js";
import { baseEndpoint } from "../src/config.js";
import { openaiClient, sent, start, useServers, type Servers } from "./helpers.js";

async function ask(servers: Servers, text = "Hi"): Promise<void> {
  await wrap(openaiClient(servers)).chat.completions.create({
    model: "gpt-test",
    messages: [{ role: "user", content: text }],
    tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }],
  });
}

describe("edge sampling and limits", () => {
  const servers = useServers();

  it("sends sampled-out requests as metadata only", async () => {
    start(servers, { sample: 0 });
    await ask(servers, "secret plans");
    const [request] = await sent(servers);
    expect(request?.metadata_only).toBe(true);
    expect(request).not.toHaveProperty("messages");
    expect(request?.response).toEqual({ tool_calls: [{ name: "get_weather" }] });
    expect(request?.usage.input_tokens).toBe(12);
    expect(JSON.stringify(servers.ingest.batches)).not.toContain("secret plans");
  });

  it("holds the daily cap across many calls and still counts every call", async () => {
    start(servers, { sample: 1, maxBodiesPerWorkloadPerDay: 3, workload: "capped" });
    for (let i = 0; i < 30; i++) await ask(servers);
    const requests = await sent(servers);
    expect(requests).toHaveLength(30);
    expect(requests.filter((r) => !r.metadata_only).length).toBeLessThanOrEqual(3);
  });

  it("sends bodies over the size limit as metadata", async () => {
    start(servers, { maxBodyBytes: 1_000 });
    await ask(servers, "x".repeat(5_000));
    const [request] = await sent(servers);
    expect(request?.metadata_only).toBe(true);
    expect(request?.tags["modelsure.body"]).toBe("over-max-body-bytes");
  });

  it("can turn scrubbing off or extend it", async () => {
    start(servers, { scrub: false });
    await ask(servers, "ada@example.com");
    start(servers, { scrub: (text) => text.replace("Paris", "[city]") });
    await ask(servers, "ada@example.com in Paris");
    const [raw, custom] = await sent(servers);
    expect(raw?.messages?.[0]).toMatchObject({ content: "ada@example.com" });
    expect(custom?.messages?.[0]).toMatchObject({ content: "[redacted:email] in [city]" });
  });

  it("reads the endpoint and key from the environment, including the documented names", async () => {
    process.env.MODELSURE_ENDPOINT = `${servers.ingest.url}/otlp/v1/traces`;
    process.env.MODELSURE_INGEST_KEY = "from-docs-variable";
    const rt = init({ sample: 1, instrumentClients: false, transport: { intervalMs: 20 } });
    expect(rt?.settings.ingestUrl).toBe(`${servers.ingest.url}/ingest/v1/requests`);
    await ask(servers);
    await sent(servers);
    expect(servers.ingest.headers[0]?.authorization).toBe("Bearer from-docs-variable");
  });

  it("prefers MODELSURE_API_KEY over the older name", () => {
    process.env.MODELSURE_API_KEY = "new";
    process.env.MODELSURE_INGEST_KEY = "old";
    expect(init({ endpoint: "http://localhost:9", instrumentClients: false })?.settings.apiKey).toBe("new");
  });

  it("warns when a remote endpoint has no key", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    init({ endpoint: "https://ingest.us.modelsure.dev", instrumentClients: false });
    expect(warn.mock.calls[0]?.[0]).toContain("no ingest key for");
    expect(warn.mock.calls[0]?.[0]).toContain("MODELSURE_API_KEY");
    warn.mockRestore();
  });

  it("adds its span processor to a registered OpenTelemetry 1.x provider, once", () => {
    const key = Symbol.for("opentelemetry.js.api.1");
    const provider = { addSpanProcessor: vi.fn() };
    const global = globalThis as Record<symbol, unknown>;
    global[key] = { trace: { getDelegate: () => provider } };
    try {
      start(servers);
      start(servers);
      expect(provider.addSpanProcessor).toHaveBeenCalledOnce();
      expect(provider.addSpanProcessor.mock.calls[0]?.[0]).toBeInstanceOf(ModelSureSpanProcessor);
    } finally {
      delete global[key];
    }
  });

  it("does nothing when disabled", async () => {
    expect(init({ endpoint: servers.ingest.url, enabled: false })).toBeUndefined();
    await ask(servers);
    expect(await sent(servers)).toEqual([]);
  });
});

describe("settings", () => {
  it.each([
    ["https://ingest.us.modelsure.dev", "https://ingest.us.modelsure.dev"],
    ["https://app.modelsure.dev/otlp/v1/traces", "https://app.modelsure.dev"],
    ["http://modelsure.internal:4318/v1/traces", "http://modelsure.internal:4318"],
    ["http://localhost:4318/ingest/v1/requests/", "http://localhost:4318"],
  ])("accepts %s as a pasted endpoint", (pasted, base) => {
    expect(baseEndpoint(pasted)).toBe(base);
  });

  it.each([
    [{ sample: 5 }, "between 0 and 1"],
    [{ endpoint: "ingest.modelsure.dev" }, "not an http(s) URL"],
    [{ maxBodyBytes: 0 }, "positive number of bytes"],
  ])("explains settings that cannot work: %j", (options, message) => {
    expect(() => init(options)).toThrow(message);
  });

  it("reports the version in package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });
});
