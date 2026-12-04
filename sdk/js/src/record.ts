/**
 * One captured model call, and its shape on the wire (`POST /ingest/v1/requests`).
 *
 * A `Call` is filled in when the call ends, with cheap property reads only. Turning it into JSON,
 * scrubbing and size checks happen later, when the sender drains its queue (`toWire`).
 *
 * Token counts follow one convention whatever the provider: `input_tokens` is every input token,
 * including those read from the prompt cache, and `cached_tokens` is the cached part of it.
 */

import { hash53 } from "./sampling.js";
import { scrubValue, type Scrubber } from "./scrub.js";

/** Tag set on a request whose body was over `maxBodyBytes` and so was sent as metadata only. */
export const TAG_BODY_TOO_LARGE = "modelsure.body";
/** Tag set on a stream the app stopped reading before it ended. */
export const TAG_STREAM = "modelsure.stream";

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface Call {
  id: string;
  model: string;
  provider?: string;
  /** Milliseconds since the epoch. */
  startedAt: number;
  totalMs: number;
  firstTokenMs?: number;
  streaming: boolean;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  workload?: string;
  tags: Record<string, string>;
  tools?: unknown[];
  toolCalls?: ToolCall[];
  messages?: unknown[];
  content?: string;
  keepBody: boolean;
}

/** The native ingest format, as `POST /ingest/v1/requests` expects each request. */
export interface WireRequest {
  id: string;
  ts: string;
  workload?: string;
  tags: Record<string, string>;
  model: string;
  provider?: string;
  messages?: unknown[];
  tools?: unknown[];
  response: { content?: string; tool_calls?: Partial<ToolCall>[] };
  usage: { input_tokens: number; output_tokens: number; cached_tokens?: number };
  latency: { first_token_ms?: number; total_ms: number };
  streaming?: boolean;
  metadata_only?: boolean;
}

export function newId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID().replace(/-/g, "");
  let id = "";
  for (let i = 0; i < 32; i++) id += Math.floor(Math.random() * 16).toString(16);
  return id;
}

/** A JSON-safe deep copy. Class instances become plain objects; functions and symbols are dropped. */
export function jsonable(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  const kind = typeof value;
  if (kind === "string" || kind === "number" || kind === "boolean") return value;
  if (kind === "bigint") return String(value);
  if (kind !== "object" || depth > 32) return undefined;
  if (Array.isArray(value)) return value.map((v) => jsonable(v, depth + 1) ?? null);
  if (value instanceof Date) return value.toISOString();
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const copy = jsonable(v, depth + 1);
    if (copy !== undefined) out[k] = copy;
  }
  return out;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export interface WireOptions {
  scrub: boolean;
  scrubbers: readonly Scrubber[];
  maxBodyBytes: number;
}

/** The request as ModelSure's native ingest format expects it. */
export function toWire(call: Call, options: WireOptions): WireRequest {
  const out: WireRequest = {
    id: call.id,
    ts: new Date(call.startedAt).toISOString(),
    tags: { ...call.tags },
    model: call.model,
    response: {},
    usage: { input_tokens: call.inputTokens ?? 0, output_tokens: call.outputTokens ?? 0 },
    latency: { total_ms: round1(call.totalMs) },
  };
  if (call.workload) out.workload = call.workload;
  if (call.provider) out.provider = call.provider;
  if (call.tools?.length) out.tools = call.tools;
  if (call.cachedTokens !== undefined) out.usage.cached_tokens = call.cachedTokens;
  if (call.firstTokenMs !== undefined) out.latency.first_token_ms = round1(call.firstTokenMs);
  if (call.streaming) out.streaming = true;

  if (call.keepBody) {
    let messages: unknown = call.messages ?? [];
    let response: WireRequest["response"] = { content: call.content ?? "" };
    if (call.toolCalls?.length) response.tool_calls = call.toolCalls;
    if (options.scrub) {
      messages = scrubValue(messages, options.scrubbers);
      response = scrubValue(response, options.scrubbers) as WireRequest["response"];
    }
    if (byteLength(JSON.stringify([messages, response])) <= options.maxBodyBytes) {
      out.messages = messages as unknown[];
      out.response = response;
      return out;
    }
    out.tags[TAG_BODY_TOO_LARGE] = "over-max-body-bytes";
  }

  out.metadata_only = true;
  if (call.toolCalls?.length) out.response = { tool_calls: call.toolCalls.map((tc) => ({ name: tc.name })) };
  return out;
}

/**
 * The key the sampler counts against: the workload name, or a fingerprint of prompt and tools.
 * ModelSure groups untagged calls by system prompt and tools; this approximates that so the daily
 * cap applies per workload even when the app names none.
 */
export function workloadKey(explicit: string | undefined, system: unknown, tools: unknown): string {
  if (explicit) return explicit;
  const names = (Array.isArray(tools) ? tools : []).map(toolName).sort();
  const text = typeof system === "string" ? system : JSON.stringify(jsonable(system) ?? "");
  return `fp:${hash53(`${text.slice(0, 8192)}\u0000${names.join("\u0000")}`, 0).toString(16)}`;
}

function toolName(tool: unknown): string {
  if (tool && typeof tool === "object") {
    const t = tool as { name?: unknown; function?: { name?: unknown } };
    const name = t.function?.name ?? t.name;
    if (typeof name === "string") return name;
  }
  return "";
}
