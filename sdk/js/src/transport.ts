/**
 * Send captured calls to ModelSure in the background.
 *
 * The promise to the app: `submit()` never throws and never waits on the network. It appends to a
 * bounded queue; when the queue is full the oldest call is dropped, because a recent call is worth
 * more than an old one. A timer drains the queue in batches, turns calls into JSON (scrubbing on the
 * way), gzips each batch where the runtime can, and posts it with retries and backoff. Only `fetch`
 * and web-standard APIs are used, so this runs in Node 18+, Bun, Deno and edge runtimes.
 *
 * Losing calls is never silent: the first time any are dropped, one warning says what happened
 * and what to do, and `status()` keeps the counts and that sentence for whoever asks later.
 */

import type { TransportOptions } from "./config.js";
import type { Call, WireRequest } from "./record.js";

const DEFAULTS: Required<TransportOptions> = {
  maxQueue: 10_000,
  maxBatch: 200,
  maxBatchBytes: 1_000_000,
  intervalMs: 2_000,
  timeoutMs: 10_000,
  maxAttempts: 5,
  backoffMs: 500,
  maxBackoffMs: 30_000,
};

type Outcome = "sent" | "retry" | "rejected";

/** What the sender has done so far, for `status()`. */
export interface Status {
  /** Calls ModelSure accepted. */
  sent: number;
  /** Calls given up on: refused, undeliverable after every retry, or pushed out of a full queue. */
  dropped: number;
  /** Calls waiting to be sent, including any batch on its way. */
  queued: number;
  /** Why calls were last dropped, as a plain sentence with the fix, or `undefined` if none were. */
  lastError: string | undefined;
}

interface Attempt {
  outcome: Outcome;
  retryAfterMs?: number;
  /** Why the attempt failed, as the sentence to show if the batch is dropped. */
  reason?: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class Transport {
  readonly options: Required<TransportOptions>;
  dropped = 0;
  sent = 0;
  private queue: Call[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private draining: Promise<void> | undefined;
  private closed = false;
  private inFlight = 0;
  private warned = false;
  private lastError: string | undefined;

  constructor(
    readonly url: string,
    private readonly apiKey: string | undefined,
    private readonly serialize: (call: Call) => WireRequest,
    options: TransportOptions = {},
    private readonly userAgent = "modelsure-js",
  ) {
    this.options = { ...DEFAULTS, ...options };
  }

  /** Queue one call. Never throws, never waits. */
  submit(call: Call): void {
    try {
      if (this.closed) return;
      if (this.queue.length >= this.options.maxQueue) {
        this.queue.shift();
        this.dropped += 1;
        this.fail(
          `modelsure: calls are dropped because the queue is full (${this.options.maxQueue} waiting for ` +
            `${this.base}). Check that ModelSure is reachable, or raise transport.maxQueue in init().`,
        );
      }
      this.queue.push(call);
      this.startTimer();
      if (this.queue.length >= this.options.maxBatch) void this.drain();
    } catch {
      // Capturing must never break the app.
    }
  }

  /** Send everything queued so far. Resolves `true` if all of it was sent within `timeoutMs`. */
  async flush(timeoutMs = 5_000): Promise<boolean> {
    const droppedBefore = this.dropped;
    let timedOut = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => {
      timeout = setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs);
    });
    const work = (async () => {
      while (!timedOut && (this.queue.length > 0 || this.draining)) await this.drain();
    })();
    await Promise.race([work, limit]);
    clearTimeout(timeout);
    return !timedOut && this.queue.length === 0 && this.dropped === droppedBefore;
  }

  /** Send what is queued (up to `timeoutMs`), then stop. */
  async shutdown(timeoutMs = 5_000): Promise<void> {
    await this.flush(timeoutMs);
    this.closed = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  status(): Status {
    const queued = this.queue.length + this.inFlight;
    return { sent: this.sent, dropped: this.dropped, queued, lastError: this.lastError };
  }

  /** Whether anything is waiting to be sent. */
  get pending(): boolean {
    return this.queue.length > 0 || this.draining !== undefined;
  }

  private startTimer(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.drain(), this.options.intervalMs);
    // In Node, do not keep the process alive just to send; the exit hook flushes instead.
    (this.timer as { unref?: () => void }).unref?.();
  }

  private drain(): Promise<void> {
    if (!this.draining) {
      this.draining = (async () => {
        while (this.queue.length > 0) {
          const batch = this.queue.splice(0, this.options.maxBatch);
          this.inFlight = batch.length;
          await this.sendBatch(batch);
          this.inFlight = 0;
        }
      })()
        .catch(() => undefined)
        .finally(() => {
          this.inFlight = 0;
          this.draining = undefined;
        });
    }
    return this.draining;
  }

  private async sendBatch(batch: Call[]): Promise<void> {
    let chunk: string[] = [];
    let size = 0;
    for (const call of batch) {
      let item: string;
      try {
        item = JSON.stringify(this.serialize(call));
      } catch {
        this.dropped += 1;
        continue;
      }
      if (chunk.length > 0 && size + item.length > this.options.maxBatchBytes) {
        await this.post(chunk);
        chunk = [];
        size = 0;
      }
      chunk.push(item);
      size += item.length + 1;
    }
    if (chunk.length > 0) await this.post(chunk);
  }

  private async post(items: string[]): Promise<void> {
    const body = `{"requests":[${items.join(",")}]}`;
    let reason: string | undefined;
    for (let attempt = 0; attempt < this.options.maxAttempts; attempt++) {
      const result = await this.postOnce(body);
      if (result.outcome === "sent") {
        this.sent += items.length;
        return;
      }
      reason = result.reason;
      if (result.outcome === "rejected" || this.closed || attempt === this.options.maxAttempts - 1) break;
      const backoff = this.options.backoffMs * 2 ** attempt * (0.5 + Math.random());
      await sleep(Math.min(result.retryAfterMs ?? backoff, this.options.maxBackoffMs));
    }
    this.dropped += items.length;
    if (reason) this.fail(reason);
  }

  private async postOnce(body: string): Promise<Attempt> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    headers["user-agent"] = this.userAgent;
    let response: Response;
    try {
      const payload = await gzip(body);
      if (payload !== body) headers["content-encoding"] = "gzip";
      response = await fetch(this.url, {
        method: "POST",
        headers,
        body: payload,
        signal: AbortSignal.timeout?.(this.options.timeoutMs),
      });
    } catch (error) {
      const timedOut = (error as { name?: unknown } | null)?.name === "TimeoutError";
      return {
        outcome: "retry",
        reason: timedOut
          ? `modelsure: ${this.base} did not answer within ${this.options.timeoutMs / 1000} seconds. ` +
            "Check that ModelSure is running and reachable. Calls are dropped until it answers."
          : `modelsure: nothing is listening at ${this.base}. Start ModelSure with 'modelsure serve', ` +
            "or set MODELSURE_ENDPOINT to where it runs. Calls are dropped until it is reachable.",
      };
    }
    const text = await response.text().catch(() => "");
    const s = response.status;
    if (response.ok) return { outcome: "sent" };
    if (s === 408 || s === 425 || s === 429 || s >= 500) {
      const after = Number(response.headers.get("retry-after"));
      return {
        outcome: "retry",
        retryAfterMs: Number.isFinite(after) && after >= 0 ? after * 1000 : undefined,
        reason:
          `modelsure: ${this.base} kept failing (HTTP ${s}). ` +
          "Calls are dropped until it recovers; its log says why.",
      };
    }
    if (s === 401 || s === 403) {
      return {
        outcome: "rejected",
        reason:
          `modelsure: ${this.base} refused the connection key (HTTP ${s}). Set MODELSURE_API_KEY to a key from ` +
          "'modelsure keys create' (not needed on the machine ModelSure runs on).",
      };
    }
    if (s === 413) {
      return {
        outcome: "rejected",
        reason:
          `modelsure: ${this.base} refused a batch as too large (HTTP 413). ` +
          "Lower transport.maxBatchBytes or maxBodyBytes in init().",
      };
    }
    const message = serverError(text);
    return {
      outcome: "rejected",
      reason: `modelsure: ${this.base} rejected a batch (HTTP ${s})${message ? `: ${message}` : "."}`,
    };
  }

  /** Record why calls were lost, and warn the first time only: one clear line, not a flood. */
  private fail(reason: string): void {
    this.lastError = reason;
    if (this.warned) return;
    this.warned = true;
    console.warn(reason);
  }

  /** The endpoint as the user set it, for messages. */
  private get base(): string {
    return this.url.replace(/\/ingest\/v1\/requests$/, "");
  }
}

/** The server's `error` message from a JSON error body, ending with a full stop. */
function serverError(body: string): string | undefined {
  try {
    const error = (JSON.parse(body) as { error?: unknown }).error;
    const message = typeof error === "string" ? error : (error as { message?: unknown } | null)?.message;
    if (typeof message !== "string" || !message.trim()) return undefined;
    const trimmed = message.trim();
    return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
  } catch {
    return undefined;
  }
}

/** Gzip with the web-standard `CompressionStream` where the runtime has it; otherwise send as is. */
async function gzip(text: string): Promise<string | ArrayBuffer> {
  if (typeof CompressionStream === "undefined") return text;
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}
