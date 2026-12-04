/**
 * The workload fingerprint: 16 hex digits that name a job by its system prompt and its tools.
 *
 * ModelSure groups calls that name no workload by this fingerprint. Computing it here, for every
 * call, lets a call sent as metadata only (no prompt) still join the workload its sampled siblings
 * define, and lets the sampler cap bodies per workload before the server has seen any text. The
 * server computes the same value (`modelsure.ingest.grouping.prompt_fingerprint`); both are checked
 * against `sdk/test-vectors/fingerprint.json`. Only the fingerprint leaves the process, never the text.
 */

/** Part types that are not text, and the kind of media each carries (as the server's `MEDIA_PART_TYPES`). */
const MEDIA_PART_TYPES: Readonly<Record<string, string>> = {
  image_url: "image",
  input_image: "image",
  image: "image",
  image_file: "image",
  input_audio: "audio",
  audio: "audio",
  audio_url: "audio",
  video_url: "video",
  video: "video",
  input_video: "video",
  file: "file",
  input_file: "file",
  document: "file",
};

const TEXT_PART_TYPES = new Set(["text", "input_text", "output_text"]);

/**
 * Message content (a string or a list of parts) as plain text, exactly as the server's `text_of`
 * flattens it: text parts give their text, other parts a marker such as `[image]`.
 */
export function textOf(content: unknown): string {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let out = "";
    for (const part of content) {
      if (typeof part === "string") out += part;
      else if (part !== null && typeof part === "object" && !Array.isArray(part)) {
        const p = part as Record<string, unknown>;
        const kind = p.type === undefined ? "text" : String(p.type);
        out += TEXT_PART_TYPES.has(kind) ? String(p.text || p.content || "") : `[${MEDIA_PART_TYPES[kind] ?? kind}]`;
      }
    }
    return out;
  }
  if (typeof content === "object") {
    const c = content as Record<string, unknown>;
    return textOf(c.text || c.content);
  }
  return String(content);
}

/** The system prompt of a chat: every system or developer message's text, joined by a blank line. */
export function systemPrompt(messages: readonly unknown[]): string {
  const texts: string[] = [];
  for (const m of messages) {
    if (m === null || typeof m !== "object") continue;
    const { role, content } = m as { role?: unknown; content?: unknown };
    if (role === "system" || role === "developer") texts.push(textOf(content));
  }
  return texts.join("\n\n");
}

/** The names of the tools on offer: OpenAI `{function: {name}}`, flat `{name}`, or Gemini `functionDeclarations`. */
export function toolNames(tools: readonly unknown[] | undefined): string[] {
  const names: string[] = [];
  for (const tool of tools ?? []) {
    if (tool === null || typeof tool !== "object") continue;
    const t = tool as { name?: unknown; function?: { name?: unknown }; functionDeclarations?: unknown };
    if (Array.isArray(t.functionDeclarations)) {
      for (const fn of t.functionDeclarations) {
        const name = (fn as { name?: unknown } | null)?.name;
        if (typeof name === "string" && name) names.push(name);
      }
      continue;
    }
    const name = t.function?.name ?? t.name;
    if (typeof name === "string" && name) names.push(name);
  }
  return names;
}

/** 16 lowercase hex digits for a system prompt and tool names, per `sdk/test-vectors/fingerprint.json`. */
export function promptFingerprint(system: string, tools: readonly string[]): string {
  // ASCII only, as the server: a date or a run of spaces must not split a workload, while
  // non-ASCII letters are kept exactly so scripts other than Latin still tell prompts apart.
  const prompt = system
    .replace(/[0-9]+/g, "0")
    .replace(/[ \t\n\r\f\v]+/g, " ")
    .replace(/^ +| +$/g, "")
    .replace(/[A-Z]/g, (c) => c.toLowerCase());
  const sorted = [...tools].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Hex(new TextEncoder().encode(`${prompt}\u001f${sorted.join(",")}`)).slice(0, 16);
}

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

/**
 * SHA-256 of `bytes`, as hex. A small synchronous implementation: `crypto.subtle.digest` is async,
 * and the fingerprint is needed inside `capture()`, which must not wait.
 */
export function sha256Hex(bytes: Uint8Array): string {
  const bitLength = bytes.length * 8;
  const padded = new Uint8Array((((bytes.length + 9 + 63) >> 6) << 6) >>> 0);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 2 ** 32));
  view.setUint32(padded.length - 4, bitLength >>> 0);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  // Typed arrays read as `number | undefined` under `noUncheckedIndexedAccess`; every index here is in range.
  const at = (array: Uint32Array, i: number) => array[i] as number;
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = at(w, i - 15);
      const y = at(w, i - 2);
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[i] = at(w, i - 16) + s0 + at(w, i - 7) + s1;
    }
    let a = at(h, 0);
    let b = at(h, 1);
    let c = at(h, 2);
    let d = at(h, 3);
    let e = at(h, 4);
    let f = at(h, 5);
    let g = at(h, 6);
    let k = at(h, 7);
    for (let i = 0; i < 64; i++) {
      const t1 = k + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + at(K, i) + at(w, i);
      const t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      k = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    const round = [a, b, c, d, e, f, g, k];
    for (let i = 0; i < 8; i++) h[i] = at(h, i) + (round[i] as number);
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, "0")).join("");
}
