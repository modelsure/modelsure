/**
 * Capture calls made with the `openai` and `@anthropic-ai/sdk` clients, with or without OpenTelemetry.
 *
 * `wrap(client)` covers one client object and works everywhere, bundled or not. `instrument()`
 * patches the client classes so every client is covered; `init()` runs it in Node, where the app
 * and the SDK load the same copy of each client. Both together still capture a call once.
 *
 * The wrappers hand back the client's own return value, untouched: the `APIPromise` keeps
 * `.withResponse()` and the rest. ModelSure listens on a side branch of that promise, and for
 * streams it taps the stream's event iterator, so every way of reading the stream (for await,
 * `tee()`, `toReadableStream()`, Anthropic's `messages.stream()` helper) is seen once. Errors from
 * the client pass straight through; errors inside ModelSure are swallowed.
 */

import { anthropicMessages, openaiChat, openaiResponses, type Accumulator, type Adapter, type Request } from "./adapters.js";
import { newId, TAG_STREAM, type Call } from "./record.js";
import { currentRuntime, type Runtime } from "./runtime.js";

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

const ORIGINAL = Symbol.for("modelsure.original");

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
 * Capture every call made through this OpenAI or Anthropic client. Returns the same client.
 *
 * ```ts
 * const openai = wrap(new OpenAI(), { workload: "support-triage" });
 * ```
 */
export function wrap<T>(client: T, options: WrapOptions = {}): T {
  const c = client as Record<string, Record<string, unknown> | undefined>;
  const targets: [Record<string, unknown> | undefined, Adapter][] = [
    [c.chat?.completions as Record<string, unknown> | undefined, openaiChat],
    [c.responses, openaiResponses],
    [c.messages, anthropicMessages],
  ];
  let wrapped = false;
  for (const [resource, adapter] of targets) {
    const method = resource?.create;
    if (!resource || typeof method !== "function") continue;
    wrapped = true;
    if (ORIGINAL in method && !options.workload) continue;
    resource.create = wrapMethod(method as AnyFunction, adapter, options.workload);
  }
  if (!wrapped) console.warn("modelsure wrap(): this is not an OpenAI or Anthropic client; it is left as it is.");
  return client;
}

/** Patch the client classes of whichever of `openai` and `@anthropic-ai/sdk` are installed. */
export async function instrument(): Promise<string[]> {
  const done: string[] = [];
  const openai = await load("openai");
  const OpenAI = (openai?.OpenAI ?? openai?.default) as Record<string, Record<string, unknown>> | undefined;
  patchClass(OpenAI?.Chat?.Completions, "Chat.Completions", openaiChat, done);
  patchClass(OpenAI?.Responses, "Responses", openaiResponses, done);
  const anthropic = await load("@anthropic-ai/sdk");
  const Anthropic = (anthropic?.Anthropic ?? anthropic?.default) as Record<string, unknown> | undefined;
  patchClass(Anthropic?.Messages, "Messages", anthropicMessages, done);
  return done;
}

/** Undo `instrument()`. Mostly for tests. */
export async function uninstrument(): Promise<void> {
  const openai = await load("openai");
  const OpenAI = (openai?.OpenAI ?? openai?.default) as Record<string, Record<string, unknown>> | undefined;
  const anthropic = await load("@anthropic-ai/sdk");
  const Anthropic = (anthropic?.Anthropic ?? anthropic?.default) as Record<string, unknown> | undefined;
  for (const cls of [OpenAI?.Chat?.Completions, OpenAI?.Responses, Anthropic?.Messages]) {
    const proto = (cls as { prototype?: Record<PropertyKey, unknown> } | undefined)?.prototype;
    const method = proto?.create as Record<PropertyKey, unknown> | undefined;
    if (proto && method && ORIGINAL in method) proto.create = method[ORIGINAL];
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

function patchClass(cls: unknown, name: string, adapter: Adapter, done: string[]): void {
  const proto = (cls as { prototype?: Record<string, unknown> } | undefined)?.prototype;
  const method = proto?.create;
  if (!proto || typeof method !== "function") return;
  if (!(ORIGINAL in method)) proto.create = wrapMethod(method as AnyFunction, adapter);
  patchedProviders.add(adapter.provider);
  done.push(`${name}.create`);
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
