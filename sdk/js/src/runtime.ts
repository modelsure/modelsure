/**
 * The running SDK: settings, sampler and sender, plus the one global instance `init()` installs.
 *
 * Everything that captures calls (client wrappers, the span processor) goes through `capture()`,
 * which decides whether the body is kept, snapshots it if so, and queues the call. Nothing here may
 * throw into the app: `capture()` swallows its own errors.
 */

import type { Settings, TransportOptions } from "./config.js";
import { promptFingerprint, toolNames } from "./fingerprint.js";
import { jsonable, toWire, type Call } from "./record.js";
import { BodySampler } from "./sampling.js";
import { Transport, type Status } from "./transport.js";
import { VERSION } from "./version.js";

type Lazy<T> = T | (() => T);

export interface CaptureBody {
  /** Messages as sent. A function is called only when the body is kept. */
  messages?: Lazy<unknown>;
  /** The answer text. A function is called only when the body is kept. */
  content?: Lazy<string | undefined>;
  /** The system prompt as text, for the workload fingerprint. Never sent on its own. */
  system?: string;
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
      if (call.tools) call.tools = jsonable(call.tools) as unknown[];
      // Every call carries its fingerprint, so one sent without its prompt still joins its workload
      // on the server, and the daily cap counts per workload even when the app names none.
      call.fingerprint = promptFingerprint(body.system ?? "", toolNames(call.tools));
      call.keepBody = this.sampler.keep(call.workload || `fp:${call.fingerprint}`, body.sampleKey ?? call.id);
      if (call.keepBody) {
        const messages = body.messages === undefined ? [] : resolveLazy(body.messages);
        const content = body.content === undefined ? undefined : resolveLazy(body.content);
        call.messages = (jsonable(messages) as unknown[] | undefined) ?? [];
        call.content = typeof content === "string" ? content : undefined;
      }
      this.transport.submit(call);
    } catch {
      // Capturing must never break the app.
    }
  }

  /** How many calls were sent, dropped and are waiting, and why calls were last dropped. */
  status(): Status {
    return this.transport.status();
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
