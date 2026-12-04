# modelsure

Send a copy of your app's model calls to [ModelSure](https://modelsure.dev), which builds a private benchmark from them and tells you, per workload, whether another model would do the job as well. The SDK is never in your request path: it records calls after they return and sends them in the background, and it never throws into your code.

## Quick start

```bash
npm install modelsure
```

```ts
import { init, wrap } from "modelsure";
import OpenAI from "openai";

init(); // reads MODELSURE_API_KEY and MODELSURE_ENDPOINT

const openai = wrap(new OpenAI(), { workload: "support-triage" });
await openai.chat.completions.create({ model: "gpt-4.1-mini", messages: [{ role: "user", content: "Hi" }] });
```

Set the two variables from Traffic → Connect in the app:

```bash
MODELSURE_ENDPOINT="https://ingest.us.modelsure.dev"   # self-hosted: http://<host>:4318
MODELSURE_API_KEY="<connection key>"                    # not needed for a server on localhost
```

The Anthropic client works the same way: `wrap(new Anthropic())`. Streams are recorded when they finish, with the time to the first piece of the answer; tool calls are kept. `MODELSURE_INGEST_KEY` and the OTLP URL shown in older docs are accepted too.

In a plain Node app, `init()` also patches the installed `openai` and `@anthropic-ai/sdk` client classes, so clients you did not wrap are captured as well. In bundled apps (Next.js, Vite, edge functions) the bundle has its own copy of each client, so use `wrap()`.

## What is sent

Every call is sent as metadata: model, tokens, time, workload, tool names. A share also keeps its prompt and answer, so ModelSure can test other models on it. Two limits decide that share, and the smaller wins:

| Option | Default | Meaning |
|---|---|---|
| `sample` | `0.05` | At most this share of traffic keeps prompt and answer |
| `maxBodiesPerWorkloadPerDay` | `200` | At most this many per workload per day, spread across the day |
| `maxBodyBytes` | `262144` | Larger prompts and answers are sent as metadata only |

The choice is made in your app, before anything is sent. Kept bodies are scrubbed first: API keys, bearer tokens, private keys, emails and card numbers are masked (`[redacted:email]`). Add your own rules with `scrub: (text) => text.replace(/ORD-\d+/g, "[order]")`, or turn scrubbing off with `scrub: false`.

Calls are batched, gzipped and posted to `POST {endpoint}/ingest/v1/requests` with `Authorization: Bearer <key>`. If ModelSure is unreachable, calls are retried with backoff and then dropped; the queue holds at most 10,000 calls and drops the oldest first. Your app carries on either way.

## Already using OpenTelemetry

Keep your exporter and `OTEL_EXPORTER_OTLP_ENDPOINT` as they are and add ModelSure as a second span processor. It sends GenAI spans (in the current semantic conventions, or OpenLLMetry's) and ignores everything else:

```ts
import { ModelSureSpanProcessor } from "modelsure";

const provider = new NodeTracerProvider({
  spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter()), new ModelSureSpanProcessor()],
});
```

With an OpenTelemetry 1.x provider already registered, `init()` adds the processor for you. This package does not depend on OpenTelemetry.

### Vercel AI SDK

AI SDK 7 reports each model call as an OpenTelemetry `chat` span, which the processor reads. `functionId` names the workload:

```ts
import { registerOTel } from "@vercel/otel";
import { registerTelemetry } from "ai";
import { OpenTelemetry } from "@ai-sdk/otel";
import { init, ModelSureSpanProcessor } from "modelsure";

export function register() {
  init();
  registerOTel({ serviceName: "web", spanProcessors: ["auto", new ModelSureSpanProcessor()] });
  registerTelemetry(new OpenTelemetry());
}

// in a route
await generateText({ model, prompt, telemetry: { functionId: "support-triage" } });
```

## Short-lived runtimes

Calls are sent every two seconds and when a Node process is about to exit. In serverless and edge functions, wait for them before the function ends:

```ts
import { flush } from "modelsure";

ctx.waitUntil(flush()); // or: await flush();
```

## API

| | |
|---|---|
| `init(options?)` | Start. Options: `apiKey`, `endpoint`, `workload`, `tags`, `sample`, `maxBodiesPerWorkloadPerDay`, `maxBodyBytes`, `scrub`, `enabled`, `instrumentClients`, `transport` |
| `wrap(client, { workload }?)` | Capture calls through one OpenAI or Anthropic client; returns the same client |
| `flush(timeoutMs?)` | Send what is queued; resolves `true` if all of it went out |
| `shutdown(timeoutMs?)` | Send what is queued, then stop |
| `ModelSureSpanProcessor` | An OpenTelemetry span processor for an existing provider |
| `scrubText(text)` | The masking `init()` applies, for checking your own text |

Runs on Node 18 and newer, Bun, Deno and edge runtimes (it uses `fetch` and web streams only).

## Folders

| Path | Contents |
|---|---|
| `src/` | The SDK: `index.ts` (entry), `instrument.ts` (client wrappers), `otel.ts` (span processor), `sampling.ts`, `scrub.ts`, `transport.ts` |
| `test/` | Tests against a local ingest server and a fake OpenAI and Anthropic API |
| `../test-vectors/` | Scrubbing cases shared with the Python SDK (`modelsure.sdk`) |

## Develop

```bash
pnpm install          # from the repository root
pnpm --filter modelsure test
pnpm --filter modelsure build
```

Licensed under Apache-2.0.
