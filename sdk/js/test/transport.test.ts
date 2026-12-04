// The sender never throws into the app, never blocks it, and gives up gracefully.

import { createServer } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { flush, init, shutdown, wrap } from "../src/index.js";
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
    provider = await startProvider();
  });
  afterEach(async () => {
    await shutdown(200);
    await provider.close();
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

  it("drops the oldest call when the queue is full", () => {
    vi.useFakeTimers();
    const transport = new Transport(`${ingest.url}/ingest/v1/requests`, undefined, serialize, { maxQueue: 3 });
    for (let n = 0; n < 5; n++) transport.submit(call(n));
    expect((transport as unknown as { queue: Call[] }).queue.map((c) => c.model)).toEqual(["m2", "m3", "m4"]);
    expect(transport.dropped).toBe(2);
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
    ingest.statuses = [401];
    const transport = new Transport(`${ingest.url}/ingest/v1/requests`, "wrong", serialize, FAST);
    transport.submit(call());
    expect(await transport.flush(5_000)).toBe(false);
    expect(ingest.requests).toEqual([]);
    expect(transport.dropped).toBe(1);
    expect(warn).toHaveBeenCalledOnce();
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

  it("ignores calls after shutdown", async () => {
    const transport = new Transport(`${ingest.url}/ingest/v1/requests`, undefined, serialize, FAST);
    await transport.shutdown();
    transport.submit(call());
    await transport.flush();
    expect(ingest.requests).toEqual([]);
  });
});
