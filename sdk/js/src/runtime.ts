/**
 * The running SDK: settings, sampler and sender, plus the one global instance `init()` installs.
 *
 * Everything that captures calls (client wrappers, the span processor) goes through `capture()`,
 * which decides whether the body is kept, snapshots it if so, and queues the call. Nothing here may
 * throw into the app: `capture()` swallows its own errors.
 */

import type { Settings, TransportOptions } from "./config.js";
import { jsonable, toWire, workloadKey, type Call } from "./record.js";
import { BodySampler } from "./sampling.js";
import { Transport } from "./transport.js";
import { VERSION } from "./version.js";

type Lazy<T> = T | (() => T);

export interface CaptureBody {
  /** Messages as sent. A function is called only when the body is kept. */
  messages?: Lazy<unknown>;
  /** The answer text. A function is called only when the body is kept. */
  content?: Lazy<string | undefined>;
  /** System prompt, for grouping calls into workloads before they are named. */
  system?: unknown;
  /** Sampling key; the trace id when there is one, so spans of one trace agree. */
  sampleKey?: string;
  /** A workload named on the call itself; wins over the client's and `init()`'s. */
  workload?: string;
}

const resolveLazy = <T>(value: Lazy<T>): T => (typeof value === "function" ? (value as () => T)() : value);

export class Runtime {
  readonly sampler: BodySampler;
  readonly transport: Transport;

  constructor(
    readonly settings: Settings,
    transport: TransportOptions = {},
  ) {
    this.sampler = new BodySampler(settings.sample, settings.maxBodiesPerWorkloadPerDay);
    this.transport = new Transport(
      settings.ingestUrl,
      settings.apiKey,
      (call) => toWire(call, settings),
      transport,
      `modelsure-js/${VERSION}`,
    );
  }

  /** Count one call, keep its body if sampled, and queue it. Never throws. */
  capture(call: Call, body: CaptureBody = {}): void {
    try {
      call.workload = body.workload ?? call.workload ?? this.settings.workload;
      call.tags = { ...this.settings.tags, ...call.tags };
      const key = workloadKey(call.workload, body.system, call.tools);
      call.keepBody = this.sampler.keep(key, body.sampleKey ?? call.id);
      if (call.keepBody) {
        const messages = body.messages === undefined ? [] : resolveLazy(body.messages);
        const content = body.content === undefined ? undefined : resolveLazy(body.content);
        call.messages = (jsonable(messages) as unknown[] | undefined) ?? [];
        call.content = typeof content === "string" ? content : undefined;
      }
      if (call.tools) call.tools = jsonable(call.tools) as unknown[];
      this.transport.submit(call);
    } catch {
      // Capturing must never break the app.
    }
  }

  flush(timeoutMs?: number): Promise<boolean> {
    return this.transport.flush(timeoutMs);
  }

  shutdown(timeoutMs?: number): Promise<void> {
    return this.transport.shutdown(timeoutMs);
  }
}

let current: Runtime | undefined;

/** The runtime `init()` installed, or undefined when the SDK is off. */
export function currentRuntime(): Runtime | undefined {
  return current;
}

/** Make `runtime` current and return the one it replaced. */
export function install(runtime: Runtime | undefined): Runtime | undefined {
  const previous = current;
  current = runtime;
  return previous;
}
