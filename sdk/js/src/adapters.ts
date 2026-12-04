/**
 * Read requests, responses and stream events from the OpenAI and Anthropic TypeScript clients.
 *
 * Each adapter knows one API's shapes: what the app passed in (`request`), what came back
 * (`finish`), and how to rebuild the answer from a stream (`stream`). They only read properties and
 * are written against plain shapes, so neither client is imported here.
 */

import { systemPrompt, textOf } from "./fingerprint.js";
import type { Call, ToolCall } from "./record.js";

type Obj = Record<string, unknown>;

export interface Request {
  model: string;
  messages: unknown[];
  /** The system prompt as text, for the workload fingerprint. */
  system: string;
  tools: unknown[] | undefined;
  workload: string | undefined;
  streaming: boolean;
}

export interface Accumulator {
  /** Take one stream event. True if it carried the first piece of the answer. */
  feed(event: unknown): boolean;
  /** Fill model, usage and tool calls into `call`; return the answer text. */
  finish(call: Call): string | undefined;
}

export interface Adapter {
  readonly provider: string;
  request(params: Obj): Request;
  finish(call: Call, result: unknown): string | undefined;
  stream(): Accumulator;
}

const obj = (v: unknown): Obj => (v !== null && typeof v === "object" ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const int = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) ? v : undefined);

function workloadFromMetadata(params: Obj): string | undefined {
  const w = obj(params.metadata).workload;
  return typeof w === "string" && w ? w : undefined;
}

function openaiChatUsage(call: Call, usage: unknown): void {
  if (usage === null || typeof usage !== "object") return;
  const u = obj(usage);
  call.inputTokens = int(u.prompt_tokens);
  call.outputTokens = int(u.completion_tokens);
  call.cachedTokens = int(obj(u.prompt_tokens_details).cached_tokens);
}

/** `client.chat.completions.create`. */
export const openaiChat: Adapter = {
  provider: "openai",
  request(params) {
    const messages = arr(params.messages);
    return {
      model: str(params.model) ?? "",
      messages,
      system: systemPrompt(messages),
      tools: Array.isArray(params.tools) ? params.tools : undefined,
      workload: workloadFromMetadata(params),
      streaming: params.stream === true,
    };
  },
  finish(call, result) {
    const r = obj(result);
    call.model = str(r.model) ?? call.model;
    openaiChatUsage(call, r.usage);
    const message = obj(obj(arr(r.choices)[0]).message);
    const toolCalls: ToolCall[] = arr(message.tool_calls).map((tc) => {
      const fn = obj(obj(tc).function);
      return { id: str(obj(tc).id) ?? "", name: str(fn.name) ?? "", arguments: str(fn.arguments) ?? "" };
    });
    call.toolCalls = toolCalls.length ? toolCalls : undefined;
    return str(message.content);
  },
  stream() {
    let model: string | undefined;
    let usage: unknown;
    const text: string[] = [];
    const tools = new Map<number, ToolCall>();
    return {
      feed(event) {
        const e = obj(event);
        model = str(e.model) ?? model;
        if (e.usage) usage = e.usage;
        let first = false;
        for (const choice of arr(e.choices).map(obj)) {
          if ((int(choice.index) ?? 0) !== 0) continue;
          const delta = obj(choice.delta);
          const piece = str(delta.content);
          if (piece) {
            text.push(piece);
            first = true;
          }
          for (const tc of arr(delta.tool_calls).map(obj)) {
            const index = int(tc.index) ?? 0;
            const slot = tools.get(index) ?? { id: "", name: "", arguments: "" };
            const fn = obj(tc.function);
            slot.id = str(tc.id) ?? slot.id;
            slot.name += str(fn.name) ?? "";
            slot.arguments += str(fn.arguments) ?? "";
            tools.set(index, slot);
            first = true;
          }
        }
        return first;
      },
      finish(call) {
        call.model = model ?? call.model;
        openaiChatUsage(call, usage);
        const calls = [...tools.entries()].sort(([a], [b]) => a - b).map(([, tc]) => tc);
        call.toolCalls = calls.length ? calls : undefined;
        return text.join("");
      },
    };
  },
};

/** `client.responses.create`. */
export const openaiResponses: Adapter = {
  provider: "openai",
  request(params) {
    const input = params.input;
    const messages: unknown[] = typeof input === "string" ? [{ role: "user", content: input }] : [...arr(input)];
    const instructions = params.instructions;
    if (instructions) messages.unshift({ role: "system", content: instructions });
    return {
      model: str(params.model) ?? "",
      messages,
      system: systemPrompt(messages),
      tools: Array.isArray(params.tools) ? params.tools : undefined,
      workload: workloadFromMetadata(params),
      streaming: params.stream === true,
    };
  },
  finish(call, result) {
    const r = obj(result);
    call.model = str(r.model) ?? call.model;
    const usage = obj(r.usage);
    if (r.usage) {
      call.inputTokens = int(usage.input_tokens);
      call.outputTokens = int(usage.output_tokens);
      call.cachedTokens = int(obj(usage.input_tokens_details).cached_tokens);
    }
    const texts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const item of arr(r.output).map(obj)) {
      if (item.type === "message") {
        for (const part of arr(item.content).map(obj)) {
          if (part.type === "output_text") texts.push(str(part.text) ?? "");
        }
      } else if (item.type === "function_call") {
        toolCalls.push({ id: str(item.call_id) ?? "", name: str(item.name) ?? "", arguments: str(item.arguments) ?? "" });
      }
    }
    call.toolCalls = toolCalls.length ? toolCalls : undefined;
    return texts.join("");
  },
  stream() {
    let final: unknown;
    return {
      feed(event) {
        const e = obj(event);
        if (e.type === "response.completed" || e.type === "response.incomplete" || e.type === "response.failed") {
          final = e.response;
        }
        return e.type === "response.output_text.delta" || e.type === "response.function_call_arguments.delta";
      },
      finish(call) {
        return final === undefined ? undefined : openaiResponses.finish(call, final);
      },
    };
  },
};

function anthropicUsage(call: Call, usage: unknown): void {
  if (usage === null || typeof usage !== "object") return;
  const u = obj(usage);
  const fresh = int(u.input_tokens);
  const read = int(u.cache_read_input_tokens);
  const written = int(u.cache_creation_input_tokens);
  if (fresh !== undefined) call.inputTokens = fresh + (read ?? 0) + (written ?? 0);
  if (read !== undefined) call.cachedTokens = read;
  const output = int(u.output_tokens);
  if (output !== undefined) call.outputTokens = output;
}

/** `client.messages.create`, which `client.messages.stream()` also goes through. */
export const anthropicMessages: Adapter = {
  provider: "anthropic",
  request(params) {
    const system = params.system;
    const messages = [...arr(params.messages)];
    if (system) messages.unshift({ role: "system", content: system });
    return {
      model: str(params.model) ?? "",
      messages,
      system: systemPrompt(messages),
      tools: Array.isArray(params.tools) ? params.tools : undefined,
      workload: undefined,
      streaming: params.stream === true,
    };
  },
  finish(call, result) {
    const r = obj(result);
    call.model = str(r.model) ?? call.model;
    anthropicUsage(call, r.usage);
    const texts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const block of arr(r.content).map(obj)) {
      if (block.type === "text") texts.push(str(block.text) ?? "");
      else if (block.type === "tool_use") {
        toolCalls.push({ id: str(block.id) ?? "", name: str(block.name) ?? "", arguments: JSON.stringify(block.input ?? {}) });
      }
    }
    call.toolCalls = toolCalls.length ? toolCalls : undefined;
    return texts.join("");
  },
  stream() {
    let model: string | undefined;
    let startUsage: unknown;
    let outputTokens: number | undefined;
    const blocks = new Map<number, { type: unknown; id: string; name: string; text: string; json: string }>();
    return {
      feed(event) {
        const e = obj(event);
        if (e.type === "message_start") {
          const message = obj(e.message);
          model = str(message.model) ?? model;
          startUsage = message.usage;
        } else if (e.type === "content_block_start") {
          const block = obj(e.content_block);
          blocks.set(int(e.index) ?? 0, {
            type: block.type,
            id: str(block.id) ?? "",
            name: str(block.name) ?? "",
            text: str(block.text) ?? "",
            json: "",
          });
        } else if (e.type === "content_block_delta") {
          const index = int(e.index) ?? 0;
          const slot = blocks.get(index) ?? { type: "text", id: "", name: "", text: "", json: "" };
          const delta = obj(e.delta);
          slot.text += str(delta.text) ?? "";
          slot.json += str(delta.partial_json) ?? "";
          blocks.set(index, slot);
          return true;
        } else if (e.type === "message_delta") {
          outputTokens = int(obj(e.usage).output_tokens);
        }
        return false;
      },
      finish(call) {
        call.model = model ?? call.model;
        anthropicUsage(call, startUsage);
        if (outputTokens !== undefined) call.outputTokens = outputTokens;
        const texts: string[] = [];
        const toolCalls: ToolCall[] = [];
        for (const [, block] of [...blocks.entries()].sort(([a], [b]) => a - b)) {
          if (block.type === "tool_use") toolCalls.push({ id: block.id, name: block.name, arguments: block.json || "{}" });
          else if (block.type === "text") texts.push(block.text);
        }
        call.toolCalls = toolCalls.length ? toolCalls : undefined;
        return texts.join("");
      },
    };
  },
};

const MEDIA_KINDS = new Set(["image", "audio", "video"]);

/** A Gemini part as an object: the SDK accepts plain strings for text parts. */
const geminiPart = (v: unknown): Obj => (typeof v === "string" ? { text: v } : obj(v));

const isContent = (v: unknown): boolean => v !== null && typeof v === "object" && ("parts" in v || "role" in v);

/** `contents` as the SDK accepts it (a string, a part, a Content, or a list of either) as Contents. */
function geminiContents(contents: unknown): Obj[] {
  if (contents === undefined || contents === null) return [];
  const list = Array.isArray(contents) ? contents : [contents];
  if (list.every(isContent)) return list.map(obj);
  return [{ role: "user", parts: list }];
}

/** `config.systemInstruction` (a string, a part, a Content, or a list of parts) as text. */
function geminiSystem(instruction: unknown): string {
  if (instruction === undefined || instruction === null) return "";
  if (typeof instruction === "string") return instruction;
  let parts: unknown[] = [instruction];
  if (Array.isArray(instruction)) parts = instruction;
  else if (isContent(instruction)) parts = arr(obj(instruction).parts);
  return textOf(parts.map(geminiPart));
}

/**
 * One Gemini Content as chat messages: role `model` becomes `assistant`, function calls become tool
 * calls, and each function response its own `tool` message. Media becomes a reference part that
 * ModelSure stores by kind and hash, never by content.
 */
function geminiMessages(content: Obj): Obj[] {
  const role = content.role === "model" ? "assistant" : "user";
  const pieces: Obj[] = [];
  const toolCalls: Obj[] = [];
  const toolMessages: Obj[] = [];
  for (const part of arr(content.parts).map(geminiPart)) {
    if (typeof part.text === "string") {
      if (part.thought !== true) pieces.push({ type: "text", text: part.text });
    } else if (part.functionCall) {
      const fc = obj(part.functionCall);
      toolCalls.push({
        id: str(fc.id) ?? "",
        type: "function",
        function: { name: str(fc.name) ?? "", arguments: JSON.stringify(fc.args ?? {}) },
      });
    } else if (part.functionResponse) {
      const fr = obj(part.functionResponse);
      toolMessages.push({
        role: "tool",
        tool_call_id: str(fr.id) ?? str(fr.name) ?? "",
        content: JSON.stringify(fr.response ?? {}),
      });
    } else if (part.inlineData || part.fileData) {
      const data = obj(part.inlineData ?? part.fileData);
      const mime = str(data.mimeType) ?? "";
      const top = mime.split("/")[0] ?? "";
      const kind = MEDIA_KINDS.has(top) ? top : "file";
      pieces.push(
        part.inlineData
          ? { type: kind, data: `data:${mime};base64,${str(data.data) ?? ""}` }
          : { type: kind, url: str(data.fileUri) ?? "" },
      );
    }
  }
  if (!pieces.length && !toolCalls.length) return toolMessages;
  const message: Obj = {
    role,
    content: pieces.every((p) => p.type === "text") ? pieces.map((p) => p.text).join("") : pieces,
  };
  if (toolCalls.length) message.tool_calls = toolCalls;
  return [message, ...toolMessages];
}

function geminiUsage(call: Call, usage: unknown): void {
  if (usage === null || typeof usage !== "object") return;
  const u = obj(usage);
  call.inputTokens = int(u.promptTokenCount);
  call.cachedTokens = int(u.cachedContentTokenCount);
  const answer = int(u.candidatesTokenCount);
  const thoughts = int(u.thoughtsTokenCount);
  // Thinking is billed as output, so it counts as output here, as it does for other providers.
  if (answer !== undefined || thoughts !== undefined) call.outputTokens = (answer ?? 0) + (thoughts ?? 0);
}

/** The answer's text and function calls in one response or stream chunk. Thoughts are not the answer. */
function geminiParts(response: Obj): { text: string[]; toolCalls: ToolCall[] } {
  const text: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const part of arr(obj(obj(arr(response.candidates)[0]).content).parts).map(obj)) {
    if (typeof part.text === "string" && part.thought !== true) text.push(part.text);
    else if (part.functionCall) {
      const fc = obj(part.functionCall);
      toolCalls.push({ id: str(fc.id) ?? "", name: str(fc.name) ?? "", arguments: JSON.stringify(fc.args ?? {}) });
    }
  }
  return { text, toolCalls };
}

function gemini(streaming: boolean): Adapter {
  return {
    provider: "google",
    request(params) {
      const config = obj(params.config);
      const system = geminiSystem(config.systemInstruction);
      const messages: unknown[] = geminiContents(params.contents).flatMap(geminiMessages);
      if (system) messages.unshift({ role: "system", content: system });
      const tools = arr(config.tools)
        .flatMap((tool) => arr(obj(tool).functionDeclarations))
        .map(obj)
        .map((fn) => ({
          name: str(fn.name) ?? "",
          description: str(fn.description) ?? "",
          parameters: fn.parametersJsonSchema ?? fn.parameters ?? { type: "object" },
        }));
      return {
        model: str(params.model) ?? "",
        messages,
        system,
        tools: tools.length ? tools : undefined,
        workload: undefined,
        streaming,
      };
    },
    finish(call, result) {
      const r = obj(result);
      call.model = str(r.modelVersion) ?? call.model;
      geminiUsage(call, r.usageMetadata);
      const { text, toolCalls } = geminiParts(r);
      call.toolCalls = toolCalls.length ? toolCalls : undefined;
      return text.join("");
    },
    stream() {
      let model: string | undefined;
      let usage: unknown;
      const text: string[] = [];
      const toolCalls: ToolCall[] = [];
      return {
        feed(chunk) {
          const c = obj(chunk);
          model = str(c.modelVersion) ?? model;
          if (c.usageMetadata) usage = c.usageMetadata;
          const parts = geminiParts(c);
          text.push(...parts.text);
          toolCalls.push(...parts.toolCalls);
          return parts.text.some(Boolean) || parts.toolCalls.length > 0;
        },
        finish(call) {
          call.model = model ?? call.model;
          geminiUsage(call, usage);
          call.toolCalls = toolCalls.length ? toolCalls : undefined;
          return text.join("");
        },
      };
    },
  };
}

/** Google Gen AI (`@google/genai`): `ai.models.generateContent`. */
export const googleGenerate = gemini(false);
/** Google Gen AI (`@google/genai`): `ai.models.generateContentStream`, which resolves to a chunk generator. */
export const googleGenerateStream = gemini(true);
