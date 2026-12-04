/**
 * Local servers for the tests: a ModelSure ingest endpoint and a fake model provider.
 *
 * Nothing here talks to the internet. The fake provider speaks just enough of the OpenAI Chat
 * Completions, OpenAI Responses and Anthropic Messages APIs (plain and streamed) for the real
 * client libraries to parse its answers. It mirrors `engine/tests/sdk/conftest.py`.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";

import type { WireRequest } from "../src/index.js";

export interface Ingest {
  url: string;
  batches: { requests: WireRequest[] }[];
  headers: IncomingMessage["headers"][];
  /** Answers to give, in order; then 202. */
  statuses: number[];
  readonly requests: WireRequest[];
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return { url, close };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function sendEvents(res: ServerResponse, events: [string | null, unknown][]): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [name, data] of events) {
    if (name) res.write(`event: ${name}\n`);
    res.write(`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
  }
  res.end();
}

export async function startIngest(): Promise<Ingest> {
  const state = {
    batches: [] as { requests: WireRequest[] }[],
    headers: [] as IncomingMessage["headers"][],
    statuses: [] as number[],
  };
  const server = await listen(async (req, res) => {
    const raw = await readBody(req);
    const status = state.statuses.shift() ?? 202;
    if (status === 202) {
      const body = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
      state.batches.push(JSON.parse(body.toString("utf8")) as { requests: WireRequest[] });
      state.headers.push(req.headers);
    }
    sendJson(res, status, status === 202 ? { ok: true } : { error: "Each request needs a 'model'" });
  });
  return {
    ...server,
    get batches() {
      return state.batches;
    },
    get headers() {
      return state.headers;
    },
    get statuses() {
      return state.statuses;
    },
    set statuses(value: number[]) {
      state.statuses = value;
    },
    get requests() {
      return state.batches.flatMap((b) => b.requests);
    },
  };
}

type Body = Record<string, unknown>;

/** A fake OpenAI and Anthropic API. Asking with `tools` gets a tool call back. */
export async function startProvider(): Promise<{ url: string; close(): Promise<void> }> {
  return listen(async (req, res) => {
    const body = JSON.parse((await readBody(req)).toString("utf8") || "{}") as Body;
    const path = (req.url ?? "").split("?")[0];
    if (path === "/v1/chat/completions") chat(res, body);
    else if (path === "/v1/responses") responses(res, body);
    else if (path === "/v1/messages") messages(res, body);
    else sendJson(res, 404, { error: { message: "not found", type: "not_found" } });
  });
}

function chat(res: ServerResponse, body: Body): void {
  const model = `${String(body.model)}-2026-01-01`;
  const usage = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17, prompt_tokens_details: { cached_tokens: 4 } };
  const tool = Array.isArray(body.tools) && body.tools.length > 0;
  if (!body.stream) {
    const message: Body = { role: "assistant", content: tool ? null : "Hello there" };
    if (tool) {
      message.tool_calls = [
        { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } },
      ];
    }
    sendJson(res, 200, {
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1,
      model,
      choices: [{ index: 0, message, finish_reason: tool ? "tool_calls" : "stop" }],
      usage,
    });
    return;
  }
  const chunk = (delta: Body) => ({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: null }],
  });
  const events: [string | null, unknown][] = [[null, chunk({ role: "assistant" })]];
  if (tool) {
    events.push(
      [null, chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "get_weather", arguments: "" } }] })],
      [null, chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] })],
      [null, chunk({ tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] })],
    );
  } else {
    events.push([null, chunk({ content: "Hel" })], [null, chunk({ content: "lo" })]);
  }
  events.push([null, { id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model, choices: [], usage }]);
  events.push([null, "[DONE]"]);
  sendEvents(res, events);
}

function responses(res: ServerResponse, body: Body): void {
  const response = {
    id: "resp_1",
    object: "response",
    created_at: 1,
    status: "completed",
    model: `${String(body.model)}-2026-01-01`,
    parallel_tool_calls: true,
    tool_choice: "auto",
    tools: [],
    output: [
      {
        id: "msg_1",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Bonjour", annotations: [] }],
      },
    ],
    usage: {
      input_tokens: 9,
      output_tokens: 2,
      total_tokens: 11,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  };
  if (!body.stream) {
    sendJson(res, 200, response);
    return;
  }
  sendEvents(res, [
    ["response.created", { type: "response.created", sequence_number: 0, response: { ...response, status: "in_progress", output: [] } }],
    [
      "response.output_text.delta",
      { type: "response.output_text.delta", sequence_number: 1, item_id: "msg_1", output_index: 0, content_index: 0, delta: "Bonjour" },
    ],
    ["response.completed", { type: "response.completed", sequence_number: 2, response }],
  ]);
}

function messages(res: ServerResponse, body: Body): void {
  const model = `${String(body.model)}-20260101`;
  const tool = Array.isArray(body.tools) && body.tools.length > 0;
  const usage = { input_tokens: 20, output_tokens: 6, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 };
  const content: Body[] = [{ type: "text", text: "Hi from Claude" }];
  if (tool) content.push({ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Paris" } });
  const message = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: tool ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage,
  };
  if (!body.stream) {
    sendJson(res, 200, message);
    return;
  }
  const events: [string | null, unknown][] = [
    ["message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi from " } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Claude" } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ];
  if (tool) {
    events.push(
      ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "get_weather", input: {} } }],
      ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"city":' } }],
      ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"Paris"}' } }],
      ["content_block_stop", { type: "content_block_stop", index: 1 }],
    );
  }
  events.push(
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 6 } }],
    ["message_stop", { type: "message_stop" }],
  );
  sendEvents(res, events);
}
