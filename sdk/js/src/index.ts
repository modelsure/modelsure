/**
 * Send a copy of your app's model calls to ModelSure, without getting in their way.
 *
 * ```ts
 * import { init, wrap } from "modelsure";
 * import OpenAI from "openai";
 *
 * init(); // reads MODELSURE_API_KEY and MODELSURE_ENDPOINT
 * const openai = wrap(new OpenAI());
 * ```
 *
 * Every call is sent as metadata (model, tokens, time, workload); a capped share also keeps its
 * prompt and answer, scrubbed of secrets and personal data before it leaves the process. Sending
 * happens in the background: the SDK never throws into a model call and never waits on the network.
 */

import { resolve, type InitOptions } from "./config.js";
import { instrument } from "./instrument.js";
import { ModelSureSpanProcessor } from "./otel.js";
import { currentRuntime, install, Runtime } from "./runtime.js";
import type { Status } from "./transport.js";

export type { InitOptions, TransportOptions } from "./config.js";
export type { WrapOptions } from "./instrument.js";
export type { WireRequest } from "./record.js";
export type { Scrubber } from "./scrub.js";
export type { Status } from "./transport.js";
export { ModelSureSpanProcessor, type SpanLike } from "./otel.js";
export { Runtime } from "./runtime.js";
export { scrubText } from "./scrub.js";
export { VERSION } from "./version.js";
export { instrument, wrap } from "./instrument.js";

let exitHookAdded = false;

/**
 * Start sending copies of model calls to ModelSure. Call once, at startup.
 *
 * In Node it also patches the installed `openai`, `@anthropic-ai/sdk` and `@google/genai` client classes, in the
 * background; `wrap(client)` covers a client for certain, in any runtime and in bundled apps. With
 * an OpenTelemetry 1.x tracer provider registered, it adds `ModelSureSpanProcessor` to it; with
 * 2.x, pass `new ModelSureSpanProcessor()` in your provider's `spanProcessors`. It never changes
 * `OTEL_EXPORTER_OTLP_ENDPOINT` or replaces a provider.
 *
 * Returns the running `Runtime`, or `undefined` when `enabled` is false. Throws only for settings
 * that cannot work, such as a `sample` above 1.
 */
export function init(options: InitOptions = {}): Runtime | undefined {
  if (options.enabled === false) {
    void shutdown();
    return undefined;
  }
  const settings = resolve(options);
  if (!settings.apiKey && !settings.isLocal) {
    console.warn(
      `modelsure: no ingest key for ${settings.endpoint}. Set MODELSURE_API_KEY to a key from ` +
        "'modelsure keys create' (or Traffic → Connect in the app); until then ModelSure will refuse the requests.",
    );
  }
  const runtime = new Runtime(settings, options.transport);
  const previous = install(runtime);
  if (previous) void previous.shutdown(2_000);
  if (options.instrumentClients !== false && isNode()) void instrument().catch(() => undefined);
  attachToRegisteredProvider();
  addExitHook();
  return runtime;
}

/** Send everything captured so far. Resolves `true` if it all went out within `timeoutMs`. */
export function flush(timeoutMs = 5_000): Promise<boolean> {
  return currentRuntime()?.flush(timeoutMs) ?? Promise.resolve(true);
}

/**
 * What the SDK has done so far: calls sent, dropped and waiting, and, if any were dropped, why, as
 * a plain sentence with the fix. All zeros before `init()`.
 */
export function status(): Status {
  return currentRuntime()?.status() ?? { sent: 0, dropped: 0, queued: 0, lastError: undefined };
}

/** Send what is queued, then stop. Calls after this are not captured until `init()` again. */
export async function shutdown(timeoutMs = 5_000): Promise<void> {
  await install(undefined)?.shutdown(timeoutMs);
}

function isNode(): boolean {
  const proc = (globalThis as { process?: { versions?: { node?: string } } }).process;
  return typeof proc?.versions?.node === "string";
}

let attachedTo: unknown;

/** Add the processor to an OpenTelemetry 1.x provider that offers `addSpanProcessor`. */
function attachToRegisteredProvider(): void {
  try {
    const api = (globalThis as Record<symbol, { trace?: { getDelegate?: () => unknown } } | undefined>)[
      Symbol.for("opentelemetry.js.api.1")
    ];
    const provider = api?.trace?.getDelegate?.() ?? api?.trace;
    const add = (provider as { addSpanProcessor?: (p: ModelSureSpanProcessor) => void } | undefined)?.addSpanProcessor;
    if (typeof add === "function" && attachedTo !== provider) {
      add.call(provider, new ModelSureSpanProcessor());
      attachedTo = provider;
    }
  } catch {
    // No OpenTelemetry, or a provider that cannot take processors after creation.
  }
}

function addExitHook(): void {
  const proc = (globalThis as { process?: { on?: (event: string, fn: () => void) => void } }).process;
  if (exitHookAdded || typeof proc?.on !== "function") return;
  exitHookAdded = true;
  // `beforeExit` fires whenever the event loop empties. Sending makes it busy again, so send only
  // when something is queued; the next `beforeExit` then finds nothing and the process exits.
  proc.on("beforeExit", () => {
    const rt = currentRuntime();
    if (rt?.transport.pending) void rt.flush(2_000);
  });
}
