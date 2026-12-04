// Calls through the real OpenAI and Anthropic clients arrive at ModelSure in the native format.

import OpenAI from "openai";
import { describe, expect, it } from "vitest";

import { instrument, wrap } from "../src/index.js";
import { claudeClient, openaiClient, sent, start, useServers } from "./helpers.js";

const WEATHER_TOOL = {
  type: "function" as const,
  function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } },
};
const CLAUDE_WEATHER_TOOL = {
  name: "get_weather",
  input_schema: { type: "object" as const, properties: { city: { type: "string" } } },
};
const WEATHER_CALL = { id: "call_1", name: "get_weather", arguments: '{"city":"Paris"}' };

describe("OpenAI chat completions", () => {
  const servers = useServers();

  it("sends the native payload with the key, gzip and a scrubbed body", async () => {
    start(servers, { workload: "support-triage", tags: { service: "billing" } });
    const openai = wrap(openaiClient(servers));
    const reply = await openai.chat.completions.create({
      model: "gpt-test",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hi, I am ada@example.com" },
      ],
    });
    expect(reply.choices[0]?.message.content).toBe("Hello there");

    const [request] = await sent(servers);
    expect(servers.ingest.headers[0]?.authorization).toBe("Bearer ms_test_key");
    expect(servers.ingest.headers[0]?.["content-encoding"]).toBe("gzip");
    expect(request).toMatchObject({
      model: "gpt-test-2026-01-01",
      provider: "openai",
      workload: "support-triage",
      tags: { service: "billing" },
      response: { content: "Hello there" },
      usage: { input_tokens: 12, output_tokens: 5, cached_tokens: 4 },
    });
    expect(request?.messages?.[1]).toEqual({ role: "user", content: "Hi, I am [redacted:email]" });
    expect(request?.latency.total_ms).toBeGreaterThan(0);
    expect(request).not.toHaveProperty("metadata_only");
    expect(request).not.toHaveProperty("streaming");
  });

  it("keeps tool definitions and tool calls", async () => {
    start(servers);
    await wrap(openaiClient(servers)).chat.completions.create({
      model: "gpt-test",
      messages: [{ role: "user", content: "Weather?" }],
      tools: [WEATHER_TOOL],
    });
    const [request] = await sent(servers);
    expect(request?.tools).toEqual([WEATHER_TOOL]);
    expect(request?.response.tool_calls).toEqual([WEATHER_CALL]);
  });

  it("records the first token and rebuilds a streamed answer", async () => {
    start(servers);
    const stream = await wrap(openaiClient(servers)).chat.completions.create({
      model: "gpt-test",
      messages: [{ role: "user", content: "Hi" }],
      stream: true,
      stream_options: { include_usage: true },
    });
    let text = "";
    for await (const chunk of stream) text += chunk.choices[0]?.delta.content ?? "";
    expect(text).toBe("Hello");

    const [request] = await sent(servers);
    expect(request?.streaming).toBe(true);
    expect(request?.response).toEqual({ content: "Hello" });
    expect(request?.usage.output_tokens).toBe(5);
    expect(request?.latency.first_token_ms).toBeGreaterThan(0);
    expect(request?.latency.first_token_ms).toBeLessThanOrEqual(request?.latency.total_ms ?? 0);
  });

  it("joins streamed tool call arguments", async () => {
    start(servers);
    const stream = await wrap(openaiClient(servers)).chat.completions.create({
      model: "gpt-test",
      messages: [{ role: "user", content: "Weather?" }],
      tools: [WEATHER_TOOL],
      stream: true,
    });
    for await (const _ of stream) void _;
    const [request] = await sent(servers);
    expect(request?.response.tool_calls).toEqual([WEATHER_CALL]);
  });

  it("tags a stream the app stopped reading", async () => {
    start(servers);
    const stream = await wrap(openaiClient(servers)).chat.completions.create({
      model: "gpt-test",
      messages: [{ role: "user", content: "Hi" }],
      stream: true,
    });
    for await (const _ of stream) break;
    const [request] = await sent(servers);
    expect(request?.tags["modelsure.stream"]).toBe("stopped-early");
  });

  it("keeps the client's promise helpers", async () => {
    start(servers);
    const { data, response } = await wrap(openaiClient(servers))
      .chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "Hi" }] })
      .withResponse();
    expect(response.status).toBe(200);
    expect(data.choices[0]?.message.content).toBe("Hello there");
    expect(await sent(servers)).toHaveLength(1);
  });

  it("names the workload from the client or from the call's metadata", async () => {
    start(servers, { workload: "default-name" });
    const named = wrap(openaiClient(servers), { workload: "from-client" });
    await named.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "Hi" }] });
    await named.chat.completions.create({
      model: "gpt-test",
      messages: [{ role: "user", content: "Hi" }],
      store: true,
      metadata: { workload: "from-call" },
    });
    await wrap(openaiClient(servers)).chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "Hi" }] });
    expect((await sent(servers)).map((r) => r.workload)).toEqual(["from-client", "from-call", "default-name"]);
  });

  it("lets client errors through untouched and records nothing", async () => {
    start(servers);
    const broken = wrap(new OpenAI({ apiKey: "test", baseURL: `${servers.provider}/missing`, maxRetries: 0 }));
    await expect(
      broken.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "Hi" }] }),
    ).rejects.toBeInstanceOf(OpenAI.NotFoundError);
    expect(await sent(servers)).toEqual([]);
  });
});

describe("OpenAI responses", () => {
  const servers = useServers();

  it("records plain and streamed responses", async () => {
    start(servers);
    const openai = wrap(openaiClient(servers));
    const plain = await openai.responses.create({ model: "gpt-test", instructions: "Answer in French.", input: "Hello" });
    expect(plain.output_text).toBe("Bonjour");
    const stream = await openai.responses.create({ model: "gpt-test", input: "Hello", stream: true });
    for await (const _ of stream) void _;

    const [first, streamed] = await sent(servers);
    expect(first?.messages).toEqual([
      { role: "system", content: "Answer in French." },
      { role: "user", content: "Hello" },
    ]);
    expect(first?.response).toEqual({ content: "Bonjour" });
    expect(first?.usage).toEqual({ input_tokens: 9, output_tokens: 2, cached_tokens: 0 });
    expect(streamed?.response).toEqual({ content: "Bonjour" });
    expect(streamed?.latency.first_token_ms).toBeGreaterThan(0);
  });
});

describe("Anthropic messages", () => {
  const servers = useServers();

  it("records the system prompt, tool use and cache reads", async () => {
    start(servers);
    await wrap(claudeClient(servers)).messages.create({
      model: "claude-test",
      max_tokens: 100,
      system: "You are terse.",
      messages: [{ role: "user", content: "Weather in Paris?" }],
      tools: [CLAUDE_WEATHER_TOOL],
    });
    const [request] = await sent(servers);
    expect(request).toMatchObject({ provider: "anthropic", model: "claude-test-20260101" });
    expect(request?.messages?.[0]).toEqual({ role: "system", content: "You are terse." });
    expect(request?.response).toEqual({
      content: "Hi from Claude",
      tool_calls: [{ id: "toolu_1", name: "get_weather", arguments: '{"city":"Paris"}' }],
    });
    // Cache reads count as input, and are reported as the cached part.
    expect(request?.usage).toEqual({ input_tokens: 120, output_tokens: 6, cached_tokens: 100 });
  });

  it("records a raw stream and the messages.stream() helper once each", async () => {
    start(servers);
    const claude = wrap(claudeClient(servers));
    const raw = await claude.messages.create({
      model: "claude-test",
      max_tokens: 100,
      messages: [{ role: "user", content: "Hi" }],
      stream: true,
    });
    for await (const _ of raw) void _;
    const helper = claude.messages.stream({
      model: "claude-test",
      max_tokens: 100,
      messages: [{ role: "user", content: "Hi" }],
      tools: [CLAUDE_WEATHER_TOOL],
    });
    expect((await helper.finalMessage()).content[0]).toMatchObject({ text: "Hi from Claude" });

    const requests = await sent(servers);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.response).toEqual({ content: "Hi from Claude" });
    expect(requests[0]?.streaming).toBe(true);
    expect(requests[1]?.response.tool_calls).toEqual([{ id: "toolu_1", name: "get_weather", arguments: '{"city":"Paris"}' }]);
    expect(requests[1]?.latency.first_token_ms).toBeGreaterThan(0);
    expect(requests[1]?.tags).not.toHaveProperty("modelsure.stream");
  });
});

describe("patching the client classes", () => {
  const servers = useServers();

  it("captures clients that were never wrapped", async () => {
    start(servers);
    expect(await instrument()).toEqual(["Chat.Completions.create", "Responses.create", "Messages.create"]);
    await openaiClient(servers).chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "Hi" }] });
    await claudeClient(servers).messages.create({ model: "claude-test", max_tokens: 10, messages: [{ role: "user", content: "Hi" }] });
    expect((await sent(servers)).map((r) => r.provider)).toEqual(["openai", "anthropic"]);
  });

  it("captures a call once when the class is patched and the client wrapped", async () => {
    start(servers);
    await instrument();
    const openai = wrap(wrap(openaiClient(servers), { workload: "named" }));
    await openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "Hi" }] });
    const requests = await sent(servers);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.workload).toBe("named");
  });

  it("captures nothing when the SDK is off", async () => {
    await instrument();
    await openaiClient(servers).chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "Hi" }] });
    expect(await sent(servers)).toEqual([]);
  });
});
