// Calls through Google Gen AI (`@google/genai`) arrive in the native format. The package is not
// installed here, so a small fake with the same shape stands in for it: like the real `Models`, it
// assigns `generateContent` and `generateContentStream` as arrow functions in its constructor.

import { describe, expect, it, vi } from "vitest";

import { promptFingerprint } from "../src/fingerprint.js";
import { instrument, wrap } from "../src/index.js";
import { uninstrument } from "../src/instrument.js";
import { sent, start, useServers } from "./helpers.js";

type Params = { model: string; contents: unknown; config?: { tools?: unknown[]; systemInstruction?: unknown } };

// `vi.hoisted` runs before the imports, so the fake is built inside it for `vi.mock` below.
const fake = vi.hoisted(() => {
  const usage = { promptTokenCount: 20, cachedContentTokenCount: 8, candidatesTokenCount: 3, thoughtsTokenCount: 4 };
  const modelVersion = "gemini-test-001";

  function reply(params: Params): unknown {
    const parts = params.config?.tools
      ? [{ functionCall: { id: "fc_1", name: "get_weather", args: { city: "Paris" } } }]
      : [{ text: "Thinking about greetings.", thought: true }, { text: "Bonjour" }];
    return { candidates: [{ content: { role: "model", parts } }], modelVersion, usageMetadata: usage };
  }

  async function* chunks(): AsyncGenerator<unknown> {
    await new Promise((resolve) => setTimeout(resolve, 5));
    yield { candidates: [{ content: { role: "model", parts: [{ text: "Bon" }] } }], modelVersion };
    yield { candidates: [{ content: { role: "model", parts: [{ text: "jour" }] } }], modelVersion, usageMetadata: usage };
  }

  // `declare`: the published build assigns these in the constructor and declares no fields.
  class Models {
    declare generateContent: (params: Params) => Promise<unknown>;
    declare generateContentStream: (params: Params) => Promise<AsyncGenerator<unknown>>;
    constructor() {
      this.generateContent = async (params) => reply(params);
      this.generateContentStream = async () => chunks();
    }
  }

  class GoogleGenAI {
    readonly models = new Models();
  }

  return { Models, GoogleGenAI };
});

vi.mock("@google/genai", () => ({ Models: fake.Models, GoogleGenAI: fake.GoogleGenAI }));

const WEATHER = {
  functionDeclarations: [{ name: "get_weather", description: "Weather now", parametersJsonSchema: { type: "object" } }],
};

describe("Google Gen AI generateContent", () => {
  const servers = useServers();

  it("records the system instruction, answer, model version and usage", async () => {
    start(servers);
    const ai = wrap(new fake.GoogleGenAI());
    await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: "Hello, I am ada@example.com",
      config: { systemInstruction: "Answer in French." },
    });
    const [request] = await sent(servers);
    expect(request).toMatchObject({
      provider: "google",
      model: "gemini-test-001",
      messages: [
        { role: "system", content: "Answer in French." },
        { role: "user", content: "Hello, I am [redacted:email]" },
      ],
      response: { content: "Bonjour" },
      usage: { input_tokens: 20, cached_tokens: 8, output_tokens: 7 },
      fingerprint: promptFingerprint("Answer in French.", []),
      edge_sampled: true,
    });
    expect(request).not.toHaveProperty("streaming");
  });

  it("reads a system instruction given as a Content or as parts the same way", async () => {
    start(servers);
    const ai = wrap(new fake.GoogleGenAI());
    for (const systemInstruction of [{ parts: [{ text: "Answer " }, { text: "in French." }] }, ["Answer in French."]]) {
      await ai.models.generateContent({ model: "gemini-2.5-flash", contents: "Hi", config: { systemInstruction } });
    }
    const requests = await sent(servers);
    expect(requests.map((r) => r.fingerprint)).toEqual(Array(2).fill(promptFingerprint("Answer in French.", [])));
  });

  it("turns a conversation with function calls, results and media into chat messages", async () => {
    start(servers);
    await wrap(new fake.GoogleGenAI()).models.generateContent({
      model: "gemini-2.5-flash",
      contents: [
        {
          role: "user",
          parts: [{ text: "What is this, and the weather?" }, { inlineData: { mimeType: "image/png", data: "iVBORw0K" } }],
        },
        { role: "model", parts: [{ functionCall: { id: "fc_0", name: "get_weather", args: { city: "Oslo" } } }] },
        { role: "user", parts: [{ functionResponse: { id: "fc_0", name: "get_weather", response: { temp: 3 } } }] },
      ],
      config: { tools: [WEATHER] },
    });
    const [request] = await sent(servers);
    expect(request?.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "What is this, and the weather?" },
          { type: "image", data: "data:image/png;base64,iVBORw0K" },
        ],
      },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "fc_0", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } }],
      },
      { role: "tool", tool_call_id: "fc_0", content: '{"temp":3}' },
    ]);
    expect(request?.tools).toEqual([{ name: "get_weather", description: "Weather now", parameters: { type: "object" } }]);
    expect(request?.response.tool_calls).toEqual([{ id: "fc_1", name: "get_weather", arguments: '{"city":"Paris"}' }]);
    expect(request?.fingerprint).toBe(promptFingerprint("", ["get_weather"]));
  });
});

describe("Google Gen AI generateContentStream", () => {
  const servers = useServers();

  it("records the first chunk, the whole answer and the last usage", async () => {
    start(servers);
    let text = "";
    for await (const chunk of await wrap(new fake.GoogleGenAI()).models.generateContentStream({
      model: "gemini-2.5-flash",
      contents: [{ role: "user", parts: [{ text: "Hello" }] }],
    })) {
      text += (chunk as { candidates: { content: { parts: { text: string }[] } }[] }).candidates[0]?.content.parts[0]?.text;
    }
    expect(text).toBe("Bonjour");
    const [request] = await sent(servers);
    expect(request).toMatchObject({
      streaming: true,
      model: "gemini-test-001",
      response: { content: "Bonjour" },
      usage: { input_tokens: 20, output_tokens: 7, cached_tokens: 8 },
    });
    expect(request?.latency.first_token_ms).toBeGreaterThan(0);
    expect(request?.latency.first_token_ms).toBeLessThanOrEqual(request?.latency.total_ms ?? 0);
  });

  it("records a stream the app stopped reading", async () => {
    start(servers);
    const ai = wrap(new fake.GoogleGenAI());
    const stream = await ai.models.generateContentStream({ model: "gemini-2.5-flash", contents: "Hi" });
    for await (const _ of stream) break;
    const [request] = await sent(servers);
    expect(request?.response).toEqual({ content: "Bon" });
    expect(request?.tags["modelsure.stream"]).toBe("stopped-early");
  });
});

describe("patching @google/genai", () => {
  const servers = useServers();

  it("captures clients created after instrument(), once even when also wrapped", async () => {
    start(servers);
    expect(await instrument()).toEqual(expect.arrayContaining(["Models.generateContent", "Models.generateContentStream"]));
    await new fake.GoogleGenAI().models.generateContent({ model: "gemini-2.5-flash", contents: "Hi" });
    await wrap(new fake.GoogleGenAI()).models.generateContent({ model: "gemini-2.5-flash", contents: "Hi" });
    expect(await sent(servers)).toHaveLength(2);
  });

  it("leaves new clients alone after uninstrument()", async () => {
    start(servers);
    await instrument();
    await uninstrument();
    const ai = new fake.GoogleGenAI();
    expect(Object.getOwnPropertyDescriptor(fake.Models.prototype, "generateContent")).toBeUndefined();
    await ai.models.generateContent({ model: "gemini-2.5-flash", contents: "Hi" });
    expect(await sent(servers)).toEqual([]);
  });
});
