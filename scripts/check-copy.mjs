#!/usr/bin/env node
// Copy check for the built app (app/dist), run by `pnpm build`. Fails on: banned words, emoji, "!" in visible text,
// a hyphen-minus used as a minus sign before a figure, and any http(s) URL in src/href of script, link or img (or a
// CSS font url) other than modelsure.dev and github.com/modelsure. Plain-language wording in the app's source is
// checked separately by scripts/check-plain.mjs, as part of `pnpm test`.
// Usage: node scripts/check-copy.mjs [dir ...]   (default: app/dist)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targets = (process.argv.slice(2).length ? process.argv.slice(2) : ["app/dist"]).map((d) =>
  path.resolve(root, d),
);

const BANNED = [
  "AI-powered",
  "insights",
  "seamless",
  "unlock",
  "accuracy",
  "score",
  "/100",
  "inconclusive",
  "incumbent",
  "samples",
  "candidate",
  "challenger",
  "book a demo",
  "sign up",
  "testimonial",
  "coming soon",
  "lorem",
];

const ALLOWED_HOSTS = [/^https?:\/\/(www\.)?modelsure\.dev(\/|$)/i, /^https?:\/\/github\.com\/modelsure(\/|$)/i];

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", hellip: "…", mdash: "—", ndash: "–", times: "×", middot: "·", minus: "−", uarr: "↑", darr: "↓", rarr: "→" };

function decode(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}

/** Visible text of an HTML file, as prose (code removed) and as all text (code kept). */
function visibleText(html) {
  const body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<head\b[\s\S]*?<\/head>/i, " ");
  const prose = body.replace(/<(pre|code|kbd|samp)\b[\s\S]*?<\/\1>/gi, " ");
  const strip = (s) => decode(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");
  // Visible attribute text (alt, title, aria-label, placeholder) counts as UI text too.
  const attrs = [...body.matchAll(/\s(?:alt|title|aria-label|placeholder)="([^"]*)"/gi)].map((m) => decode(m[1]));
  return { prose: `${strip(prose)} ${attrs.join(" ")}`, all: `${strip(body)} ${attrs.join(" ")}` };
}

const EMOJI = /(?![©®™←-⇿⌘⌥⇧])\p{Extended_Pictographic}/u;

const problems = [];
let files = 0;

for (const dir of targets) {
  const all = walk(dir);
  if (all.length === 0) {
    console.log(`check-copy: ${path.relative(root, dir)} not built, skipped`);
    continue;
  }
  for (const file of all) {
    const rel = path.relative(root, file);
    if (file.endsWith(".html")) {
      files++;
      const html = fs.readFileSync(file, "utf8");
      const { prose, all: text } = visibleText(html);
      for (const word of BANNED) {
        const re = new RegExp(`(^|[^\\p{L}\\p{N}_-])${word.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?=$|[^\\p{L}\\p{N}_])`, "iu");
        const m = re.exec(text);
        if (m) problems.push(`${rel}: banned word "${word}" in "${context(text, m.index)}"`);
      }
      const emoji = EMOJI.exec(text);
      if (emoji) problems.push(`${rel}: emoji "${emoji[0]}" in "${context(text, emoji.index)}"`);
      const bang = /!(?!=)/.exec(prose);
      if (bang) problems.push(`${rel}: "!" in visible text: "${context(prose, bang.index)}"`);
      const minus = /(^|[\s([,=:])-(?=\d)/.exec(prose);
      if (minus) problems.push(`${rel}: hyphen used as a minus sign: "${context(prose, minus.index)}"`);

      for (const m of html.matchAll(/<(script|link|img|source|iframe)\b[^>]*?\s(?:src|href|srcset)="([^"]+)"/gi)) {
        const href = m[2];
        if (/^https?:\/\//i.test(href) && !ALLOWED_HOSTS.some((r) => r.test(href))) {
          problems.push(`${rel}: third-party ${m[1].toLowerCase()} ${href}`);
        }
      }
    } else if (file.endsWith(".css")) {
      const css = fs.readFileSync(file, "utf8");
      for (const m of css.matchAll(/url\(\s*["']?(https?:\/\/[^"')]+)/gi)) {
        if (!ALLOWED_HOSTS.some((r) => r.test(m[1]))) problems.push(`${rel}: third-party url ${m[1]}`);
      }
      if (/@import\s+(url\()?["']?https?:/i.test(css)) problems.push(`${rel}: CSS @import from another host`);
    }
  }
}

function context(text, at) {
  return text.slice(Math.max(0, at - 40), at + 40).trim();
}

if (problems.length) {
  console.error(`check-copy: ${problems.length} problem(s) in ${files} pages\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`check-copy: ${files} pages clean`);
