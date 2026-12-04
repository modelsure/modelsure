/**
 * A secondary OpenTelemetry span processor that sends model-call spans to ModelSure.
 *
 * Teams that already trace usually export to Datadog, Grafana, Honeycomb or Langfuse through
 * `OTEL_EXPORTER_OTLP_ENDPOINT`. Pointing that at ModelSure would break their tracing, so ModelSure
 * never touches it. Add this processor beside the ones you have:
 *
 * ```ts
 * new NodeTracerProvider({ spanProcessors: [yourExporterProcessor, new ModelSureSpanProcessor()] });
 * registerOTel({ serviceName: "web", spanProcessors: ["auto", new ModelSureSpanProcessor()] });
 * ```
 *
 * It picks out GenAI spans as they end and queues them in ModelSure's format through the same
 * sampler, scrubber and sender as `wrap()`. Spans are read in the current GenAI conventions
 * (`gen_ai.input.messages`, as the Vercel AI SDK 7 emits) and in OpenLLMetry's indexed form
 * (`gen_ai.prompt.0.content`). A workload is named by `modelsure.workload` on the span, or by
 * `gen_ai.agent.name` on an ancestor (the AI SDK's `functionId`). Spans from providers whose client
 * classes `init()` patched are skipped, so a call is never sent twice.
 *
 * The OpenTelemetry packages are not imported: the processor matches the `SpanProcessor` interface
 * by shape, so this SDK adds no dependency.
 */

import { systemPrompt } from "./fingerprint.js";
import { patchedProviders } from "./instrument.js";
import { newId, type Call, type ToolCall } from "./record.js";
import { currentRuntime } from "./runtime.js";

type Attributes = Record<string, unknown>;

/** The parts of an OpenTelemetry span the processor reads (SDK 1.x and 2.x). */
export interface SpanLike {
  name: string;
  attributes: Attributes;
  startTime: [number, number];
  endTime: [number, number];
  events?: { name: string; attributes?: Attributes }[];
  spanContext(): { traceId: string; spanId: string };
  parentSpanContext?: { spanId: string };
  parentSpanId?: string;
  instrumentationScope?: { name: string };
  instrumentationLibrary?: { name: string };
}

const MODEL_OPERATIONS = new Set(["chat", "text_completion", "generate_content", "completion"]);
const PROVIDER_FAMILY: Record<string, string> = {
  openai: "openai",
  "az.ai.openai": "openai",
  "azure.ai.openai": "openai",
  anthropic: "anthropic",
  "gcp.gen_ai": "google",
  "gcp.gemini": "google",
};
const MAX_OPEN_SPANS = 10_000;

export class ModelSureSpanProcessor {
  /** Workload names inherited by open spans, keyed by span id. */
  private readonly workloads = new Map<string, string>();

  onStart(span: SpanLike): void {
    try {
      const own = str(span.attributes["modelsure.workload"]) ?? str(span.attributes["gen_ai.agent.name"]);
      const parent = span.parentSpanContext?.spanId ?? span.parentSpanId;
      const name = own ?? (parent ? this.workloads.get(parent) : undefined);
      if (name && this.workloads.size < MAX_OPEN_SPANS) this.workloads.set(span.spanContext().spanId, name);
    } catch {
      // Capturing must never break the app.
    }
  }

  onEnd(span: SpanLike): void {
    const rt = currentRuntime();
    let spanId: string | undefined;
    try {
      spanId = span.spanContext().spanId;
      if (rt) captureSpan(span, this.workloads.get(spanId));
    } catch {
      // Capturing must never break the app.
    } finally {
      if (spanId) this.workloads.delete(spanId);
    }
  }

  async forceFlush(): Promise<void> {
    await currentRuntime()?.flush();
  }

  async shutdown(): Promise<void> {
    this.workloads.clear();
  }
}

function captureSpan(span: SpanLike, inherited: string | undefined): void {
  const rt = currentRuntime();
  const a = span.attributes ?? {};
  const model = str(a["gen_ai.response.model"]) ?? str(a["gen_ai.request.model"]);
  if (!rt || !model) return;
  const operation = a["gen_ai.operation.name"];
  if (operation !== undefined && !MODEL_OPERATIONS.has(String(operation))) return;
  const provider = str(a["gen_ai.provider.name"]) ?? str(a["gen_ai.system"]);
  const scope = span.instrumentationScope?.name ?? span.instrumentationLibrary?.name ?? "";
  if (alreadyCaptured(provider, scope)) return;

  const start = hrMs(span.startTime);
  const call: Call = {
    id: newId(),
    model,
    provider,
    startedAt: start,
    totalMs: hrMs(span.endTime) - start,
    firstTokenMs: firstTokenMs(a),
    streaming: Boolean(a["gen_ai.request.stream"] ?? a["llm.is_streaming"]),
    inputTokens: int(a, "gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens"),
    outputTokens: int(a, "gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens"),
    cachedTokens: int(a, "gen_ai.usage.cache_read.input_tokens", "gen_ai.usage.cache_read_input_tokens"),
    tags: {},
    tools: tools(a),
    keepBody: false,
  };
  const calls = outputToolCalls(a);
  if (calls.length) call.toolCalls = calls;
  // Read the messages for every span: the system prompt in them gives the workload fingerprint.
  const messages = inputMessages(span, a);
  rt.capture(call, {
    messages,
    content: () => outputText(span, a),
    system: systemPrompt(messages),
    sampleKey: span.spanContext().traceId,
    workload: str(a["modelsure.workload"]) ?? inherited,
  });
}

function alreadyCaptured(provider: string | undefined, scope: string): boolean {
  const family =
    PROVIDER_FAMILY[(provider ?? "").toLowerCase()] ?? ["openai", "anthropic"].find((p) => scope.toLowerCase().includes(p));
  return family !== undefined && patchedProviders.has(family);
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

function int(a: Attributes, ...names: string[]): number | undefined {
  for (const name of names) {
    const v = a[name];
    if (typeof v === "number" && Number.isInteger(v)) return v;
  }
  return undefined;
}

function hrMs([seconds, nanos]: [number, number]): number {
  return seconds * 1000 + nanos / 1e6;
}

function firstTokenMs(a: Attributes): number | undefined {
  const seconds = a["gen_ai.client.operation.time_to_first_chunk"] ?? a["gen_ai.response.time_to_first_chunk"];
  if (typeof seconds === "number") return seconds * 1000;
  const ms = a["ai.response.msToFirstChunk"];
  return typeof ms === "number" ? ms : undefined;
}

function json(value: unknown): unknown {
  if (typeof value !== "string") return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

type Part = { type?: unknown; content?: unknown; id?: unknown; name?: unknown; arguments?: unknown };

/** `{ role, parts: [{ type: "text", content }] }` becomes `{ role, content }` when every part is text. */
function flattenParts(message: unknown): unknown {
  const m = message as { role?: unknown; parts?: Part[] } | null;
  if (!m || typeof m !== "object" || !Array.isArray(m.parts)) return message;
  if (m.parts.every((p) => p?.type === "text")) {
    return { role: m.role, content: m.parts.map((p) => String(p.content ?? "")).join("") };
  }
  return { role: m.role, content: m.parts };
}

/** Collect `prefix.0.role`, `prefix.0.content`, `prefix.1.role`, … into a list of objects. */
function indexed(a: Attributes, prefix: string): Attributes[] {
  const items = new Map<number, Attributes>();
  for (const [key, value] of Object.entries(a)) {
    if (!key.startsWith(`${prefix}.`)) continue;
    const rest = key.slice(prefix.length + 1);
    const dot = rest.indexOf(".");
    const index = Number(rest.slice(0, dot));
    if (dot <= 0 || !Number.isInteger(index)) continue;
    const item = items.get(index) ?? {};
    item[rest.slice(dot + 1)] = value;
    items.set(index, item);
  }
  return [...items.entries()].sort(([x], [y]) => x - y).map(([, item]) => item);
}

function eventJson(span: SpanLike, name: string, attribute: string): unknown {
  const event = span.events?.find((e) => e.name === name && e.attributes);
  return event ? json(event.attributes?.[attribute]) : undefined;
}

function inputMessages(span: SpanLike, a: Attributes): unknown[] {
  const messages: unknown[] = [];
  const rawSystem = a["gen_ai.system_instructions"];
  const system = json(rawSystem) ?? rawSystem;
  if (system) {
    messages.push(Array.isArray(system) ? flattenParts({ role: "system", parts: system }) : { role: "system", content: system });
  }
  const parsed = json(a["gen_ai.input.messages"]);
  if (Array.isArray(parsed)) return [...messages, ...parsed.map(flattenParts)];
  const prompt = indexed(a, "gen_ai.prompt");
  if (prompt.length) return [...messages, ...prompt.map((m) => ({ role: m.role, content: m.content }))];
  const legacy = eventJson(span, "gen_ai.content.prompt", "gen_ai.prompt");
  return [...messages, ...(Array.isArray(legacy) ? legacy : [])];
}

function outputParts(a: Attributes): Part[] | undefined {
  const parsed = json(a["gen_ai.output.messages"]);
  if (!Array.isArray(parsed)) return undefined;
  return parsed.flatMap((m: { parts?: Part[] } | null) => (Array.isArray(m?.parts) ? m.parts : []));
}

function outputText(span: SpanLike, a: Attributes): string {
  const parts = outputParts(a);
  if (parts) return parts.filter((p) => p?.type === "text").map((p) => String(p.content ?? "")).join("");
  const completion = indexed(a, "gen_ai.completion");
  if (completion.length) return String(completion[0]?.content ?? "");
  const legacy = eventJson(span, "gen_ai.content.completion", "gen_ai.completion");
  const first = Array.isArray(legacy) ? (legacy[0] as { content?: unknown } | undefined) : undefined;
  return String(first?.content ?? "");
}

function outputToolCalls(a: Attributes): ToolCall[] {
  const parts = outputParts(a);
  if (parts) {
    return parts
      .filter((p) => p?.type === "tool_call")
      .map((p) => ({
        id: String(p.id ?? ""),
        name: String(p.name ?? ""),
        arguments: typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.arguments ?? {}),
      }));
  }
  return indexed(a, "gen_ai.completion.0.tool_calls").map((tc) => ({
    id: String(tc.id ?? ""),
    name: String(tc.name ?? ""),
    arguments: String(tc.arguments ?? ""),
  }));
}

function tools(a: Attributes): unknown[] | undefined {
  const parsed = json(a["gen_ai.tool.definitions"]);
  if (Array.isArray(parsed)) return parsed;
  const functions = indexed(a, "llm.request.functions");
  return functions.length ? functions : undefined;
}
