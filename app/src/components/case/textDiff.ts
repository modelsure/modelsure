// Word-level difference between two outputs, for emphasis in the side-by-side case view.
// Pure; no dependency. Longest common subsequence over tokens, with the common prefix and suffix trimmed
// first so long, mostly equal outputs stay fast.

export interface Seg { text: string; changed: boolean }
export interface TextDiff {
  a: Seg[];
  b: Seg[];
  /** True when the two texts are identical. */
  same: boolean;
  /** True when the texts were too long to compare; segments then carry no emphasis. */
  skipped: boolean;
}

/** Largest LCS table we build (cells). Beyond this the outputs are shown without emphasis. */
const MAX_CELLS = 1_500_000;

/**
 * Words (letters with their combining marks, digits, `_`; inner `.` `-` `'` kept with the word, and `,`
 * inside a number such as 1,10,293), runs of space, and single symbols.
 */
export function tokenize(s: string): string[] {
  return s.match(/\s+|[\p{L}\p{M}\p{N}_]+(?:(?:['.\-–]|,(?=\p{N}))[\p{L}\p{M}\p{N}_]+)*|[^\s\p{L}\p{M}\p{N}_]/gu) ?? [];
}

const isSpace = (t: string) => /^\s+$/.test(t);

function merge(tokens: string[], changed: boolean[]): Seg[] {
  // A space between two changed words is part of the change, so the emphasis reads as one phrase.
  const flags = changed.slice();
  for (let i = 1; i < tokens.length - 1; i++) {
    if (isSpace(tokens[i]!) && flags[i - 1] && flags[i + 1]) flags[i] = true;
  }
  // Leading or trailing space of a change is not emphasised.
  for (let i = 0; i < tokens.length; i++) if (isSpace(tokens[i]!) && flags[i] && !(flags[i - 1] && flags[i + 1])) flags[i] = false;
  const out: Seg[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const last = out[out.length - 1];
    if (last && last.changed === flags[i]) last.text += tokens[i];
    else out.push({ text: tokens[i]!, changed: flags[i]! });
  }
  return out;
}

export function diffText(a: string, b: string): TextDiff {
  if (a === b) return { a: a ? [{ text: a, changed: false }] : [], b: b ? [{ text: b, changed: false }] : [], same: true, skipped: false };
  const ta = tokenize(a);
  const tb = tokenize(b);

  let pre = 0;
  while (pre < ta.length && pre < tb.length && ta[pre] === tb[pre]) pre++;
  let suf = 0;
  while (suf < ta.length - pre && suf < tb.length - pre && ta[ta.length - 1 - suf] === tb[tb.length - 1 - suf]) suf++;

  const ma = ta.slice(pre, ta.length - suf);
  const mb = tb.slice(pre, tb.length - suf);
  const ca = new Array<boolean>(ta.length).fill(false);
  const cb = new Array<boolean>(tb.length).fill(false);

  const n = ma.length;
  const m = mb.length;
  if ((n + 1) * (m + 1) > MAX_CELLS) {
    return { a: [{ text: a, changed: false }], b: [{ text: b, changed: false }], same: false, skipped: true };
  }

  // dp[i][j] = LCS length of ma[i..] and mb[j..]
  const w = m + 1;
  const dp = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = ma[i] === mb[j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (ma[i] === mb[j]) { i++; j++; }
    else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) { ca[pre + i] = !isSpace(ma[i]!); i++; }
    else { cb[pre + j] = !isSpace(mb[j]!); j++; }
  }
  for (; i < n; i++) ca[pre + i] = !isSpace(ma[i]!);
  for (; j < m; j++) cb[pre + j] = !isSpace(mb[j]!);

  return { a: merge(ta, ca), b: merge(tb, cb), same: false, skipped: false };
}
