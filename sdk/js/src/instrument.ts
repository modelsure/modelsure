/**
 * Capture calls made with the `openai`, `@anthropic-ai/sdk` and `@google/genai` clients, with or
 * without OpenTelemetry.
 *
 * `wrap(client)` covers one client object and works everywhere, bundled or not. `instrument()`
 * patches the client classes so every client is covered; `init()` runs it in Node, where the app
 * and the SDK load the same copy of each client. Both together still capture a call once.
 *
 * The wrappers hand back the client's own return value, untouched: the `APIPromise` keeps
 * `.withResponse()` and the rest. ModelSure listens on a side branch of that promise, and for
 * streams it taps the stream's event iterator, so every way of reading the stream (for await,
 * `tee()`, `toReadableStream()`, Anthropic's `messages.stream()` helper) is seen once. Gemini's
 * `generateContentStream` resolves to an async generator; its `for await` iterator is tapped the
 * same way. Errors from the client pass straight through; errors inside ModelSure are swallowed.
 */

import {
  anthropicMessages,
  googleGenerate,
  googleGenerateStream,
  openaiChat,
  openaiResponses,
  type Accumulator,
  type Adapter,
  type Request,
} from "./adapters.js";
import { newId, TAG_STREAM, type Call } from "./record.js";
import { currentRuntime, type Runtime } from "./runtime.js";

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

const ORIGINAL = Symbol.for("modelsure.original");

// Setters `patchClass` puts on a prototype for methods a class assigns per instance; see there.
const instanceSetters = new WeakSet<object>();

/** Providers whose client classes are patched. The span processor skips their spans. */
export const patchedProviders = new Set<string>();

// True while an original client method runs, so a patched class method called from a wrapped
// client does not record the same call twice. Client methods start their request synchronously.
let inside = false;

export interface WrapOptions {
  /** Workload for calls through this client that do not name their own. */
  workload?: string;
}

/**
 * Capture every call made through this OpenAI, Anthropic or Google Gen AI client. Returns the same client.
 *
 * ```ts
 * const openai = wrap(new OpenAI(), { workload: "support-triage" });
 * const ai = wrap(new GoogleGenAI({}));
 * ```
 */
export function wrap<T>(client: T, options: WrapOptions = {}): T {
  const c = client as Record<string, Record<string, unknown> | undefined>;
  const targets: [Record<string, unknown> | undefined, string, Adapter][] = [
    [c.chat?.completions as Record<string, unknown> | undefined, "create", openaiChat],
    [c.responses, "create", openaiResponses],
    [c.messages, "create", anthropicMessages],
    [c.models, "generateContent", googleGenerate],
    [c.models, "generateContentStream", googleGenerateStream],
  ];
  let wrapped = false;
  for (const [resource, name, adapter] of targets) {
    const method = resource?.[name];
    if (!resource || typeof method !== "function") continue;
    wrapped = true;
    if (ORIGINAL in method && !options.workload) continue;
    resource[name] = wrapMethod(method as AnyFunction, adapter, options.workload);
  }
  if (!wrapped) {
    console.warn("modelsure wrap(): this is not an OpenAI, Anthropic or Google Gen AI client; it is left as it is.");
  }
  return client;
}

/** A class, its name for `instrument()`'s answer, the method to wrap, and whether instances assign it. */
type Target = [cls: unknown, label: string, method: string, adapter: Adapter, perInstance: boolean];

/** The client classes and methods `instrument()` patches, from whichever clients are installed. */
async function classTargets(): Promise<Target[]> {
  const openai = await load("openai");
  const OpenAI = (openai?.OpenAI ?? openai?.default) as Record<string, Record<string, unknown>> | undefined;
  const anthropic = await load("@anthropic-ai/sdk");
  const Anthropic = (anthropic?.Anthropic ?? anthropic?.default) as Record<string, unknown> | undefined;
  const genai = await load("@google/genai");
  return [
    [OpenAI?.Chat?.Completions, "Chat.Completions", "create", openaiChat, false],
    [OpenAI?.Responses, "Responses", "create", openaiResponses, false],
    [Anthropic?.Messages, "Messages", "create", anthropicMessages, false],
    [genai?.Models, "Models", "generateContent", googleGenerate, true],
    [genai?.Models, "Models", "generateContentStream", googleGenerateStream, true],
  ];
}

/** Patch the client classes of whichever of `openai`, `@anthropic-ai/sdk` and `@google/genai` are installed. */
export async function instrument(): Promise<string[]> {
  const done: string[] = [];
  for (const target of await classTargets()) patchClass(...target, done);
  return done;
}

/** Undo `instrument()`. Mostly for tests. */
export async function uninstrument(): Promise<void> {
  for (const [cls, , name] of await classTargets()) {
    const proto = (cls as { prototype?: Record<PropertyKey, unknown> } | undefined)?.prototype;
    if (!proto) continue;
    const setter = Object.getOwnPropertyDescriptor(proto, name)?.set;
    if (setter && instanceSetters.has(setter)) {
      delete proto[name];
      continue;
    }
    const method = proto[name] as Record<PropertyKey, unknown> | undefined;
    if (method && ORIGINAL in method) proto[name] = method[ORIGINAL];
  }
  patchedProviders.clear();
}

async function load(name: string): Promise<Record<string, unknown> | undefined> {
  try {
    // A computed specifier keeps bundlers from requiring a client the app does not use.
    return (await import(/* webpackIgnore: true */ /* @vite-ignore */ name)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Wrap `method` for every instance of `cls`. A method on the prototype is wrapped in place. Some
 * clients (`@google/genai`'s `Models`) assign their methods as arrow functions in the constructor
 * instead (`perInstance`); for those a setter on the prototype catches the assignment and stores the wrapped
 * function on the instance. Instances created before that setter exists are not covered, which is
 * why `wrap(client)` is the sure way.
 */
function patchClass(
  cls: unknown,
  label: string,
  method: string,
  adapter: Adapter,
  perInstance: boolean,
  done: string[],
): void {
  const proto = (cls as { prototype?: Record<string, unknown> } | undefined)?.prototype;
  if (!proto) return;
  const descriptor = Object.getOwnPropertyDescriptor(proto, method);
  const current = proto[method];
  if (typeof current === "function") {
    if (!(ORIGINAL in current)) proto[method] = wrapMethod(current as AnyFunction, adapter);
  } else if (perInstance && !descriptor) {
    const set = function (this: object, fn: unknown): void {
      const value = typeof fn === "function" ? wrapMethod(fn as AnyFunction, adapter) : fn;
      Object.defineProperty(this, method, { value, writable: true, configurable: true, enumerable: true });
    };
    instanceSetters.add(set);
    Object.defineProperty(proto, method, { get: () => undefined, set, configurable: true });
  } else if (!(descriptor?.set && instanceSetters.has(descriptor.set))) {
    return;
  }
  patchedProviders.add(adapter.provider);
  done.push(`${label}.${method}`);
}

function wrapMethod(original: AnyFunction, adapter: Adapter, workload?: string): AnyFunction {
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    const pending = inside ? undefined : Pending.begin(adapter, args[0], workload);
    if (!pending) return original.apply(this, args);
    const was = inside;
    inside = true;
    let result: unknown;
    try {
      result = original.apply(this, args);
    } finally {
      inside = was;
    }
    return pending.observe(result);
  };
  Object.defineProperty(wrapped, ORIGINAL, { value: original });
  return wrapped;
}

class Pending {
  readonly startedAt = Date.now();
  private readonly t0 = now();

  private constructor(
    private readonly rt: Runtime,
    private readonly adapter: Adapter,
    private readonly request: Request,
  ) {}

  static begin(adapter: Adapter, params: unknown, workload?: string): Pending | undefined {
    const rt = currentRuntime();
    if (!rt) return undefined;
    try {
      const request = adapter.request((params ?? {}) as Record<string, unknown>);
      request.workload ??= workload;
      return new Pending(rt, adapter, request);
    } catch {
      return undefined;
    }
  }

  elapsedMs(): number {
    return now() - this.t0;
  }

  /** Watch the result on a side branch and hand the original back. */
  observe(result: unknown): unknown {
    try {
      if (isThenable(result)) result.then((value) => this.settle(value), () => undefined);
      else this.settle(result);
    } catch {
      // Capturing must never break the app.
    }
    return result;
  }

  private settle(value: unknown): void {
    try {
      if (this.request.streaming) tapStream(value, new Tracker(this, this.adapter.stream()));
      else this.record((call) => this.adapter.finish(call, value));
    } catch {
      // Capturing must never break the app.
    }
  }

  record(fill: (call: Call) => string | undefined, firstTokenMs?: number, stoppedEarly = false): void {
    const req = this.request;
    const call: Call = {
      id: newId(),
      model: req.model,
      provider: this.adapter.provider,
      startedAt: this.startedAt,
      totalMs: this.elapsedMs(),
      firstTokenMs,
      streaming: req.streaming,
      tags: {},
      tools: req.tools,
      keepBody: false,
    };
    const content = fill(call);
    if (stoppedEarly) call.tags[TAG_STREAM] = "stopped-early";
    this.rt.capture(call, { messages: req.messages, system: req.system, content, workload: req.workload });
  }
}

class Tracker {
  private firstTokenMs: number | undefined;
  private ended = false;

  constructor(
    private readonly pending: Pending,
    private readonly acc: Accumulator,
  ) {}

  feed(event: unknown): void {
    try {
      if (this.acc.feed(event) && this.firstTokenMs === undefined) this.firstTokenMs = this.pending.elapsedMs();
    } catch {
      // A malformed event only costs this call's record.
    }
  }

  end(complete: boolean): void {
    if (this.ended) return;
    this.ended = true;
    try {
      this.pending.record((call) => this.acc.finish(call), this.firstTokenMs, !complete);
    } catch {
      // Capturing must never break the app.
    }
  }
}

/** Route the stream's events through `tracker` without changing what the app reads. */
function tapStream(stream: unknown, tracker: Tracker): void {
  const s = stream as { iterator?: unknown; [Symbol.asyncIterator]?: unknown } | null;
  if (!s || typeof s !== "object") return;
  if (typeof s.iterator === "function") {
    // Stainless clients (openai, @anthropic-ai/sdk) read every path through `this.iterator()`.
    const source = s.iterator.bind(s) as () => AsyncIterator<unknown>;
    s.iterator = () => tap(source(), tracker);
  } else if (typeof s[Symbol.asyncIterator] === "function") {
    const source = (s[Symbol.asyncIterator] as () => AsyncIterator<unknown>).bind(s);
    s[Symbol.asyncIterator] = () => tap(source(), tracker);
  }
}

async function* tap(source: AsyncIterator<unknown>, tracker: Tracker): AsyncGenerator<unknown> {
  let complete = false;
  let failed = false;
  try {
    for await (const event of { [Symbol.asyncIterator]: () => source }) {
      tracker.feed(event);
      yield event;
    }
    complete = true;
  } catch (error) {
    failed = true; // A failed call is the client's to report; ModelSure records successful calls.
    throw error;
  } finally {
    if (!failed) tracker.end(complete);
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value !== null && typeof value === "object" && typeof (value as { then?: unknown }).then === "function";
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}
