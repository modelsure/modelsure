// The sender never throws into the app, never blocks it, and gives up gracefully.

import { createServer } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { flush, init, shutdown, status, wrap } from "../src/index.js";
import { newId, type Call } from "../src/record.js";
import { Transport } from "../src/transport.js";
import { FAST, openaiClient } from "./helpers.js";
import { startIngest, startProvider, type Ingest } from "./servers.js";

async function closedPort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

const call = (n = 0): Call => ({
  id: newId(),
  model: `m${n}`,
  startedAt: Date.now(),
  totalMs: 1,
  streaming: false,
  tags: {},
  keepBody: false,
});

const serialize = (c: Call) => ({ model: c.model }) as never;

describe("when ModelSure is unreachable", () => {
  let provider: { url: string; close(): Promise<void> };
  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    provider = await startProvider();
  });
  afterEach(async () => {
    await shutdown(200);
    await provider.close();
    vi.restoreAllMocks();
  });

  it("keeps model calls fast and never throws", async () => {
    init({ endpoint: await closedPort(), apiKey: "k", sample: 1, instrumentClients: false, transport: FAST });
    const openai = wrap(openaiClient({ ingest: undefined as never, provider: provider.url }));
    const started = performance.now();
    for (let i = 0; i < 20; i++) {
      await openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "Hi" }] });
    }
    expect((performance.now() - started) / 20).toBeLessThan(250);
    expect(await flush(300)).toBe(false);
  });

  it("does not throw for a host that does not resolve", async () => {
    init({ endpoint: "http://modelsure.invalid", apiKey: "k", sample: 1, instrumentClients: false, transport: FAST });
    const openai = wrap(openaiClient({ ingest: undefined as never, provider: provider.url }));
    const reply = await openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "Hi" }] });
    expect(reply.choices[0]?.message.content).toBe("Hello there");
  });
});

describe("Transport", () => {
  let ingest: Ingest;
  beforeEach(async () => {
    ingest = await startIngest();
  });
  afterEach(async () => {
    await ingest.close();
  });

  it("drops the oldest call when the queue is full, and says so once", () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const transport = new Transport(`${ingest.url}/ingest/v1/requests`, undefined, serialize, { maxQueue: 3 });
    for (let n = 0; n < 5; n++) transport.submit(call(n));
    expect((transport as unknown as { queue: Call[] }).queue.map((c) => c.model)).toEqual(["m2", "m3", "m4"]);
    const full =
      `modelsure: calls are dropped because the queue is full (3 waiting for ${ingest.url}). ` +
      "Check that ModelSure is reachable, or raise transport.maxQueue in init().";
    expect(transport.status()).toEqual({ sent: 0, dropped: 2, queued: 3, lastError: full });
    expect(warn.mock.calls).toEqual([[full]]);
    warn.mockRestore();
    vi.useRealTimers();
  });

  it("retries server errors", async () => {
    ingest.statuses = [503, 429];
    const transport = new Transport(`${ingest.url}/ingest/v1/requests`, "k", serialize, FAST);
    transport.submit(call());
    expect(await transport.flush(5_000)).toBe(true);
    expect(ingest.requests.map((r) => r.model)).toEqual(["m0"]);
    await transport.shutdown();
  });

  it("does not retry a refused key, and says so once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    ingest.statuses = [401, 401];
    const transport = new Transport(`${ingest.url}/ingest/v1/requests`, "wrong", serialize, FAST);
    transport.submit(call());
    expect(await transport.flush(5_000)).toBe(false);
    transport.submit(call());
    await transport.flush(5_000);
    expect(ingest.requests).toEqual([]);
    const refused =
      `modelsure: ${ingest.url} refused the connection key (HTTP 401). Set MODELSURE_API_KEY to a key from ` +
      "'modelsure keys create' (not needed on the machine ModelSure runs on).";
    expect(transport.status()).toEqual({ sent: 0, dropped: 2, queued: 0, lastError: refused });
    expect(warn.mock.calls).toEqual([[refused]]);
    warn.mockRestore();
    await transport.shutdown();
  });

  it.each([
    [413, "refused a batch as too large (HTTP 413). Lower transport.maxBatchBytes or maxBodyBytes in init()."],
    [422, "rejected a batch (HTTP 422): Each request needs a 'model'."],
  ])("explains a batch refused with HTTP %i", async (code, sentence) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    ingest.statuses = [code];
    const transport = new Transport(`${ingest.url}/ingest/v1/requests`, "k", serialize, FAST);
    transport.submit(call());
    await transport.flush(5_000);
    expect(ingest.batches).toEqual([]);
    expect(warn.mock.calls).toEqual([[`modelsure: ${ingest.url} ${sentence}`]]);
    warn.mockRestore();
    await transport.shutdown();
  });

  it("warns once per runtime whatever the cause, and keeps the latest reason", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    ingest.statuses = [401, 413];
    const transport = new Transport(`${ingest.url}/ingest/v1/requests`, "k", serialize, FAST);
    transport.submit(call(0));
    await transport.flush(5_000);
    transport.submit(call(1));
    await transport.flush(5_000);
    transport.submit(call(2));
    await transport.flush(5_000);
    expect(warn).toHaveBeenCalledOnce();
    expect(transport.status()).toMatchObject({ sent: 1, dropped: 2, queued: 0 });
    expect(transport.status().lastError).toContain("HTTP 413");
    warn.mockRestore();
    await transport.shutdown();
  });

  it("says what to do when nothing is listening", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const url = await closedPort();
    const transport = new Transport(`${url}/ingest/v1/requests`, undefined, serialize, { ...FAST, maxAttempts: 2 });
    transport.submit(call());
    expect(transport.status()).toMatchObject({ queued: 1, lastError: undefined });
    expect(await transport.flush(5_000)).toBe(false);
    const sentence =
      `modelsure: nothing is listening at ${url}. Start ModelSure with 'modelsure serve', ` +
      "or set MODELSURE_ENDPOINT to where it runs. Calls are dropped until it is reachable.";
    expect(warn.mock.calls).toEqual([[sentence]]);
    expect(transport.status()).toEqual({ sent: 0, dropped: 1, queued: 0, lastError: sentence });
    warn.mockRestore();
    await transport.shutdown();
  });

  it("splits large batches", async () => {
    const transport = new Transport(
      `${ingest.url}/ingest/v1/requests`,
      undefined,
      (c) => ({ model: c.model, pad: "x".repeat(80) }) as never,
      { ...FAST, maxBatchBytes: 200 },
    );
    for (let n = 0; n < 6; n++) transport.submit(call(n));
    expect(await transport.flush()).toBe(true);
    expect(ingest.requests).toHaveLength(6);
    expect(ingest.batches.length).toBeGreaterThanOrEqual(3);
    await transport.shutdown();
  });

  it("reports what was sent through status()", async () => {
    expect(status()).toEqual({ sent: 0, dropped: 0, queued: 0, lastError: undefined });
    init({ endpoint: ingest.url, sample: 1, instrumentClients: false, transport: FAST });
    const provider = await startProvider();
    await wrap(openaiClient({ ingest, provider: provider.url })).chat.completions.create({
      model: "gpt-test",
      messages: [{ role: "user", content: "Hi" }],
    });
    expect(await flush()).toBe(true);
    expect(status()).toEqual({ sent: 1, dropped: 0, queued: 0, lastError: undefined });
    await shutdown();
    await provider.close();
  });

  it("ignores calls after shutdown", async () => {
    const transport = new Transport(`${ingest.url}/ingest/v1/requests`, undefined, serialize, FAST);
    await transport.shutdown();
    transport.submit(call());
    await transport.flush();
    expect(ingest.requests).toEqual([]);
  });
});
