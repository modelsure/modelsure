// With OpenTelemetry already set up, ModelSure adds one processor and leaves the rest alone.

import { OpenTelemetry } from "@ai-sdk/otel";
import { trace, type Attributes } from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { generateText, registerTelemetry, streamText } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ModelSureSpanProcessor } from "../src/index.js";
import { instrument } from "../src/instrument.js";
import { sent, start, useServers } from "./helpers.js";

let apm: InMemorySpanExporter;
let provider: BasicTracerProvider;

beforeEach(() => {
  apm = new InMemorySpanExporter();
  provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(apm), new ModelSureSpanProcessor()],
  });
  trace.setGlobalTracerProvider(provider);
});

afterEach(async () => {
  await provider.shutdown();
  trace.disable();
});

function chatSpan(extra: Attributes = {}): void {
  const attributes: Attributes = {
    "gen_ai.operation.name": "chat",
    "gen_ai.provider.name": "gcp.gemini",
    "gen_ai.request.model": "gemini-test",
    "gen_ai.response.model": "gemini-test-001",
    "gen_ai.usage.input_tokens": 30,
    "gen_ai.usage.output_tokens": 7,
    "gen_ai.system_instructions": JSON.stringify([{ type: "text", content: "Be kind." }]),
    "gen_ai.input.messages": JSON.stringify([
      { role: "user", parts: [{ type: "text", content: "My key is sk-proj-EXAMPLEnotARealKey0000000000" }] },
    ]),
    "gen_ai.output.messages": JSON.stringify([
      {
        role: "assistant",
        parts: [
          { type: "text", content: "Please rotate it." },
          { type: "tool_call", id: "c1", name: "rotate_key", arguments: { now: true } },
        ],
      },
    ]),
    ...extra,
  };
  trace.getTracer("my-app").startActiveSpan("chat gemini-test", { attributes }, (span) => span.end());
}

describe("ModelSureSpanProcessor", () => {
  const servers = useServers();

  it("sends GenAI spans and leaves the existing exporter and variables alone", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://apm.example.test";
    start(servers);
    chatSpan();
    trace.getTracer("my-app").startActiveSpan("db.query", (span) => span.end());

    expect(apm.getFinishedSpans().map((s) => s.name)).toEqual(["chat gemini-test", "db.query"]);
    expect(process.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("https://apm.example.test");
    const [request] = await sent(servers);
    expect(request).toMatchObject({ model: "gemini-test-001", provider: "gcp.gemini" });
    expect(request?.messages).toEqual([
      { role: "system", content: "Be kind." },
      { role: "user", content: "My key is [redacted:key]" },
    ]);
    expect(request?.response).toEqual({
      content: "Please rotate it.",
      tool_calls: [{ id: "c1", name: "rotate_key", arguments: '{"now":true}' }],
    });
    expect(request?.usage).toEqual({ input_tokens: 30, output_tokens: 7 });
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  });

  it("reads OpenLLMetry's indexed attributes", async () => {
    start(servers);
    trace.getTracer("traceloop").startActiveSpan(
      "mistral.chat",
      {
        attributes: {
          "gen_ai.system": "Mistral",
          "gen_ai.request.model": "mistral-test",
          "gen_ai.usage.prompt_tokens": 11,
          "gen_ai.usage.completion_tokens": 3,
          "gen_ai.prompt.0.role": "system",
          "gen_ai.prompt.0.content": "Be terse.",
          "gen_ai.prompt.1.role": "user",
          "gen_ai.prompt.1.content": "Hi",
          "gen_ai.completion.0.content": "Hello",
          "modelsure.workload": "greeter",
        },
      },
      (span) => span.end(),
    );
    const [request] = await sent(servers);
    expect(request?.workload).toBe("greeter");
    expect(request?.messages).toEqual([
      { role: "system", content: "Be terse." },
      { role: "user", content: "Hi" },
    ]);
    expect(request?.response).toEqual({ content: "Hello" });
  });

  it("ignores spans that are not model calls", async () => {
    start(servers);
    chatSpan({ "gen_ai.operation.name": "embeddings" });
    trace.getTracer("my-app").startActiveSpan("http.request", (span) => span.end());
    expect(await sent(servers)).toEqual([]);
  });

  it("skips spans for clients it already patched", async () => {
    start(servers);
    await instrument();
    chatSpan({ "gen_ai.provider.name": "openai" });
    expect(await sent(servers)).toEqual([]);
  });

  it("keeps metadata only for sampled-out spans", async () => {
    start(servers, { sample: 0 });
    chatSpan();
    const [request] = await sent(servers);
    expect(request?.metadata_only).toBe(true);
    expect(request?.response).toEqual({ tool_calls: [{ name: "rotate_key" }] });
  });
});

describe("Vercel AI SDK telemetry", () => {
  const servers = useServers();
  const usage = (input: number, output: number) => ({
    inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: output, text: output, reasoning: undefined },
  });

  const model = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text" as const, text: "Hello there" }],
      finishReason: { unified: "stop" as const, raw: "stop" },
      usage: usage(10, 3),
      warnings: [],
    }),
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "text-start" as const, id: "1" },
          { type: "text-delta" as const, id: "1", delta: "Hel" },
          { type: "text-delta" as const, id: "1", delta: "lo" },
          { type: "text-end" as const, id: "1" },
          {
            type: "finish" as const,
            finishReason: { unified: "stop" as const, raw: "stop" },
            usage: usage(10, 2),
          },
        ],
      }),
    }),
  });

  it("captures generateText and streamText, named by functionId", async () => {
    start(servers);
    registerTelemetry(new OpenTelemetry());
    await generateText({ model, system: "Be brief.", prompt: "Hi", telemetry: { functionId: "greeter" } });
    const stream = streamText({ model, prompt: "Hi" });
    for await (const _ of stream.textStream) void _;
    await new Promise((resolve) => setTimeout(resolve, 50));

    const [generated, streamed] = await sent(servers);
    expect(generated).toMatchObject({
      model: "mock-model-id",
      workload: "greeter",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hi" },
      ],
      response: { content: "Hello there" },
      usage: { input_tokens: 10, output_tokens: 3 },
    });
    expect(streamed?.response).toEqual({ content: "Hello" });
    expect(streamed?.latency.first_token_ms).toBeGreaterThan(0);
  });
});
