#!/usr/bin/env node
// Copy check for the built site (web/out) and app (app/dist). Plan §7, docs/12 §10.3.
// Fails on: banned words, emoji, "!" in visible text, a hyphen-minus used as a minus sign before a
// figure, and any http(s) URL in src/href of script, link or img (or a CSS font url) other than
// modelsure.dev and github.com/modelsure. Exception: "score" is allowed under /docs/statistics/.
// Plain language (docs/12 §10.3): the site's prose outside /docs/, and the plain-first docs pages
// (PLAIN_DOCS), may not use the retired words or the method words. Elements marked data-detail
// ("Show the numbers") and code are left out of that check.
// Usage: node scripts/check-copy.mjs [dir ...]   (default: web/out app/dist)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targets = (process.argv.slice(2).length ? process.argv.slice(2) : ["web/out", "app/dist"]).map((d) =>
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

/** docs/12 §10.3, case-insensitive, whole word. Retired words, then method words. */
const PLAIN_NEVER = [
  "baseline", "contenders?", "candidates?", "bench", "margin", "intervals?", "noise floor", "judge only", "judge-only",
  "step-level", "single-call", "strata", "stratum", "least bad", "eval budget", "drift", "drifting", "freshness",
  "verdicts?", "matrix", "cells?", "snapshot", "labels?", "labelled", "labelling", "rubrics?", "curation", "curate",
  "sign-off", "signed off", "bodies", "fingerprint", "replay", "n=\\d+", "private beta", "request access",
];
const PLAIN_METHOD = [
  "FDR", "false discovery", "Benjamini", "Hochberg", "calibration", "calibrated", "non-inferior", "non-inferiority",
  "p-value", "Wilson", "Jensen", "divergence", "bits", "confidence", "\\d+(\\.\\d+)?% (interval|level)",
];
const PLAIN_RE = [...PLAIN_NEVER, ...PLAIN_METHOD].map(
  (w) => [w, new RegExp(`(^|[^\\p{L}\\p{N}_-])(${w})(?=$|[^\\p{L}\\p{N}_-])`, "iu")],
);

/** Plain-first docs pages (docs/12 §9), checked like the site. */
const PLAIN_DOCS = [
  "quickstart", "cloud/quickstart", "try-with-a-file", "understanding-results", "concepts/home", "concepts/verdicts",
  "how-it-works", "deployment-modes", "cloud/overview",
].map((slug) => `/docs/${slug}/index.html`);

/** Removes every element carrying a data-detail attribute, with its content (nested same-name tags counted). */
function withoutDetail(html) {
  let out = html;
  for (;;) {
    const open = /<([a-z][a-z0-9-]*)\b[^>]*\sdata-detail(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?[^>]*>/i.exec(out);
    if (!open) return out;
    const tag = open[1].toLowerCase();
    const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
    re.lastIndex = open.index + open[0].length;
    let depth = 1;
    let end = out.length;
    for (let m; (m = re.exec(out)); ) {
      depth += m[1] ? -1 : 1;
      if (depth === 0) {
        end = m.index + m[0].length;
        break;
      }
    }
    out = out.slice(0, open.index) + " " + out.slice(end);
  }
}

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
    const url = "/" + path.relative(dir, file).replace(/\\/g, "/");
    if (file.endsWith(".html")) {
      files++;
      const html = fs.readFileSync(file, "utf8");
      const { prose, all: text } = visibleText(html);
      const statistics = url.startsWith("/docs/statistics/");
      const plainPage = path.basename(dir) === "out" && (!url.startsWith("/docs/") || PLAIN_DOCS.includes(url));
      if (plainPage) {
        const plainProse = visibleText(withoutDetail(html)).prose;
        for (const [word, re] of PLAIN_RE) {
          const m = re.exec(plainProse);
          if (m) problems.push(`${rel}: plain language: "${m[2]}" (${word}) in "${context(plainProse, m.index)}"`);
        }
      }

      for (const word of BANNED) {
        if (word === "score" && statistics) continue;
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
