/**
 * Send captured calls to ModelSure in the background.
 *
 * The promise to the app: `submit()` never throws and never waits on the network. It appends to a
 * bounded queue; when the queue is full the oldest call is dropped, because a recent call is worth
 * more than an old one. A timer drains the queue in batches, turns calls into JSON (scrubbing on the
 * way), gzips each batch where the runtime can, and posts it with retries and backoff. Only `fetch`
 * and web-standard APIs are used, so this runs in Node 18+, Bun, Deno and edge runtimes.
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class Transport {
  readonly options: Required<TransportOptions>;
  dropped = 0;
  sent = 0;
  private queue: Call[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private draining: Promise<void> | undefined;
  private closed = false;
  private warnedAuth = false;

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
          await this.sendBatch(batch);
        }
      })()
        .catch(() => undefined)
        .finally(() => {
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
    for (let attempt = 0; attempt < this.options.maxAttempts; attempt++) {
      const [outcome, retryAfterMs] = await this.postOnce(body);
      if (outcome === "sent") {
        this.sent += items.length;
        return;
      }
      if (outcome === "rejected" || this.closed || attempt === this.options.maxAttempts - 1) break;
      const backoff = this.options.backoffMs * 2 ** attempt * (0.5 + Math.random());
      await sleep(Math.min(retryAfterMs ?? backoff, this.options.maxBackoffMs));
    }
    this.dropped += items.length;
  }

  private async postOnce(body: string): Promise<[Outcome, number | undefined]> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    headers["user-agent"] = this.userAgent;
    try {
      const payload = await gzip(body);
      if (payload !== body) headers["content-encoding"] = "gzip";
      const response = await fetch(this.url, {
        method: "POST",
        headers,
        body: payload,
        signal: AbortSignal.timeout?.(this.options.timeoutMs),
      });
      await response.arrayBuffer().catch(() => undefined);
      if (response.ok) return ["sent", undefined];
      const s = response.status;
      if (s === 408 || s === 425 || s === 429 || s >= 500) {
        const after = Number(response.headers.get("retry-after"));
        return ["retry", Number.isFinite(after) && after >= 0 ? after * 1000 : undefined];
      }
      if ((s === 401 || s === 403) && !this.warnedAuth) {
        this.warnedAuth = true;
        console.warn(
          `modelsure: ${this.url} refused the connection key (HTTP ${s}). ` +
            "Check MODELSURE_API_KEY; requests are dropped until it is fixed.",
        );
      }
      return ["rejected", undefined];
    } catch {
      return ["retry", undefined];
    }
  }
}

/** Gzip with the web-standard `CompressionStream` where the runtime has it; otherwise send as is. */
async function gzip(text: string): Promise<string | ArrayBuffer> {
  if (typeof CompressionStream === "undefined") return text;
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}
