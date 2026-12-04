// How a recorded output or message reads on screen. JSON is pretty-printed with two spaces (key order kept,
// so baseline and contender line up for the diff); a `{"tool_use": {name, input}}` envelope reads as a tool call.

export type Formatted =
  | { kind: 'text'; text: string }
  | { kind: 'json'; text: string }
  | { kind: 'tool_call'; text: string; tool: string };

function parseJson(raw: string): unknown {
  const t = raw.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function formatOutput(raw: string): Formatted {
  const v = parseJson(raw);
  if (v === undefined) return { kind: 'text', text: raw };
  if (isObject(v) && isObject(v.tool_use) && typeof v.tool_use.name === 'string') {
    return { kind: 'tool_call', tool: v.tool_use.name, text: JSON.stringify(v.tool_use.input ?? {}, null, 2) };
  }
  return { kind: 'json', text: JSON.stringify(v, null, 2) };
}

/** Text used to compare two outputs: the formatted body, prefixed by the tool name for tool calls. */
export function comparable(f: Formatted): string {
  return f.kind === 'tool_call' ? `${f.tool}\n${f.text}` : f.text;
}

/** The system prompt's rules (`R1.` … or the lines after "Rules:"), for the Label screen. */
export function promptRules(systemPrompt: string): string[] {
  const lines = systemPrompt.split('\n').map((l) => l.trim()).filter(Boolean);
  const numbered = lines.filter((l) => /^R\d+\.\s/.test(l));
  if (numbered.length) return numbered;
  const at = lines.findIndex((l) => /^rules:?$/i.test(l));
  if (at === -1) return [];
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (!/^([-*•]|\d+[.)])\s/.test(l)) break;
    out.push(l);
  }
  return out;
}
