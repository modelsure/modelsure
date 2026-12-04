/** Options for `init()`, read from arguments first and the environment second. */

import { rulesFor, type Rule, type Scrubber } from "./scrub.js";

export const DEFAULT_ENDPOINT = "http://localhost:4318";
export const DEFAULT_SAMPLE = 0.05;
export const DEFAULT_MAX_BODIES_PER_WORKLOAD_PER_DAY = 200;
export const DEFAULT_MAX_BODY_BYTES = 262_144;

export interface TransportOptions {
  /** Most calls held in memory; the oldest is dropped beyond this. Default 10,000. */
  maxQueue?: number;
  /** Most calls in one request. Default 200. */
  maxBatch?: number;
  /** Most bytes (before gzip) in one request. Default 1,000,000. */
  maxBatchBytes?: number;
  /** How often queued calls are sent, in milliseconds. Default 2,000. */
  intervalMs?: number;
  /** Time limit for one request, in milliseconds. Default 10,000. */
  timeoutMs?: number;
  /** Tries per batch before it is dropped. Default 5. */
  maxAttempts?: number;
  /** First wait between tries, in milliseconds; it doubles each time. Default 500. */
  backoffMs?: number;
  /** Longest wait between tries, in milliseconds. Default 30,000. */
  maxBackoffMs?: number;
}

export interface InitOptions {
  /** Connection key. Defaults to `MODELSURE_API_KEY` (or `MODELSURE_INGEST_KEY`). Not needed on localhost. */
  apiKey?: string;
  /** Where to send. Defaults to `MODELSURE_ENDPOINT`, then `http://localhost:4318`. Any ModelSure URL works. */
  endpoint?: string;
  /** Name for calls that do not name their own. */
  workload?: string;
  /** Added to every call, for example `{ service: "billing" }`. */
  tags?: Record<string, string>;
  /** The most of traffic that keeps prompt and answer, from 0 to 1. Default 0.05. */
  sample?: number;
  /** The daily cap on prompts and answers kept per workload. With `sample`, the smaller wins. Default 200. */
  maxBodiesPerWorkloadPerDay?: number;
  /** Prompts and answers larger than this are sent as metadata only. Default 262,144. */
  maxBodyBytes?: number;
  /** Mask secrets and personal data (default `true`). A function, or several, adds your own masking. */
  scrub?: boolean | Scrubber | readonly Scrubber[];
  /**
   * What to mask besides secrets, which are always masked: any of `payment`, `government_ids`,
   * `contact` and `network`. Default: all but `network`.
   */
  scrubCategories?: readonly string[];
  /** `false` makes `init()` do nothing, for tests and local runs. */
  enabled?: boolean;
  /** Patch the installed OpenAI, Anthropic and Google Gen AI client classes (Node, unbundled). Default `true`. */
  instrumentClients?: boolean;
  /** Queue, batch and retry limits. */
  transport?: TransportOptions;
}

export interface Settings {
  endpoint: string;
  apiKey: string | undefined;
  ingestUrl: string;
  isLocal: boolean;
  workload: string | undefined;
  tags: Record<string, string>;
  sample: number;
  maxBodiesPerWorkloadPerDay: number;
  maxBodyBytes: number;
  scrub: boolean;
  scrubbers: readonly Scrubber[];
  scrubRules: readonly Rule[];
}

// The app's Connect screen and older docs show the OTLP traces URL and `MODELSURE_INGEST_KEY`.
// Accept both so a pasted value works; the SDK always posts to the native requests endpoint.
const KEY_VARIABLES = ["MODELSURE_API_KEY", "MODELSURE_INGEST_KEY"] as const;
const KNOWN_SUFFIXES = ["/ingest/v1/requests", "/ingest/v1/traces", "/otlp/v1/traces", "/v1/traces", "/otlp"];

/** Read an environment variable where there is an environment (Node, Bun, Deno with access). */
export function env(name: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const value = proc?.env?.[name];
  return value ? value : undefined;
}

/** Reduce any ModelSure URL a user might paste to the base the SDK posts under. */
export function baseEndpoint(url: string): string {
  let out = url.trim().replace(/\/+$/, "");
  for (const suffix of KNOWN_SUFFIXES) {
    if (out.endsWith(suffix)) {
      out = out.slice(0, -suffix.length);
      break;
    }
  }
  return out;
}

/** Build `Settings`, throwing an `Error` with a plain message for values that cannot work. */
export function resolve(options: InitOptions): Settings {
  const sample = options.sample ?? DEFAULT_SAMPLE;
  if (!(sample >= 0 && sample <= 1)) {
    throw new Error(`modelsure init({ sample: ${sample} }): use a share between 0 and 1, such as 0.05.`);
  }
  const cap = options.maxBodiesPerWorkloadPerDay ?? DEFAULT_MAX_BODIES_PER_WORKLOAD_PER_DAY;
  if (cap < 0) throw new Error("modelsure init({ maxBodiesPerWorkloadPerDay }) cannot be negative.");
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!(maxBodyBytes > 0)) throw new Error("modelsure init({ maxBodyBytes }) must be a positive number of bytes.");

  const raw = options.endpoint ?? env("MODELSURE_ENDPOINT") ?? DEFAULT_ENDPOINT;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    parsed = new URL("invalid:");
  }
  if (!parsed.protocol.startsWith("http")) {
    throw new Error(
      `MODELSURE_ENDPOINT "${raw}" is not an http(s) URL. ` +
        "Copy it from Traffic → Connect, for example https://ingest.us.modelsure.dev.",
    );
  }
  const endpoint = baseEndpoint(raw);
  const scrub = options.scrub ?? true;
  let scrubRules: readonly Rule[];
  try {
    scrubRules = rulesFor(options.scrubCategories);
  } catch (error) {
    throw new Error(`modelsure init({ scrubCategories }): ${(error as Error).message}`);
  }
  return {
    endpoint,
    apiKey: options.apiKey ?? KEY_VARIABLES.map(env).find(Boolean),
    ingestUrl: `${endpoint}/ingest/v1/requests`,
    isLocal: ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname),
    workload: options.workload,
    tags: { ...options.tags },
    sample,
    maxBodiesPerWorkloadPerDay: cap,
    maxBodyBytes,
    scrub: scrub !== false,
    scrubbers: typeof scrub === "function" ? [scrub] : Array.isArray(scrub) ? scrub : [],
    scrubRules,
  };
}
