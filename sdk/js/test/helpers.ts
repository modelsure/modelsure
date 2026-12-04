/** Shared by the tests: servers that start and stop around each test, and a quick `init()`. */

import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { afterEach, beforeEach } from "vitest";

import { flush, init, shutdown, type InitOptions, type Runtime, type WireRequest } from "../src/index.js";
import { uninstrument } from "../src/instrument.js";
import { startIngest, startProvider, type Ingest } from "./servers.js";

export const FAST = { intervalMs: 20, backoffMs: 5, maxBackoffMs: 20, timeoutMs: 2_000 };

export interface Servers {
  ingest: Ingest;
  provider: string;
}

/** Start an ingest server and a fake provider before each test; stop them and the SDK after. */
export function useServers(): Servers {
  const servers = {} as Servers;
  let closeProvider: () => Promise<void> = async () => undefined;
  beforeEach(async () => {
    for (const name of ["MODELSURE_API_KEY", "MODELSURE_INGEST_KEY", "MODELSURE_ENDPOINT"]) delete process.env[name];
    servers.ingest = await startIngest();
    const provider = await startProvider();
    servers.provider = provider.url;
    closeProvider = provider.close;
  });
  afterEach(async () => {
    await shutdown(1_000);
    await uninstrument();
    await servers.ingest.close();
    await closeProvider();
  });
  return servers;
}

/** `init()` aimed at the test ingest server, sending fast and keeping every body unless told. */
export function start(servers: Servers, options: InitOptions = {}): Runtime {
  const rt = init({
    endpoint: servers.ingest.url,
    apiKey: "ms_test_key",
    sample: 1,
    instrumentClients: false,
    transport: FAST,
    ...options,
  });
  if (!rt) throw new Error("init() returned nothing");
  return rt;
}

/** Everything the ingest server received, after a flush. */
export async function sent(servers: Servers): Promise<WireRequest[]> {
  await flush(5_000);
  return servers.ingest.requests;
}

export const openaiClient = (servers: Servers) =>
  new OpenAI({ apiKey: "test", baseURL: `${servers.provider}/v1`, maxRetries: 0 });

export const claudeClient = (servers: Servers) =>
  new Anthropic({ apiKey: "test", baseURL: servers.provider, maxRetries: 0 });
