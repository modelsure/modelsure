#!/usr/bin/env node
// check-plain (docs/12-plain-language-and-cloud.md §10.3, app). Scans the user-visible text of the app: JSX text and
// string literals that contain a space, in app/src/**/*.tsx plus lib/plain.ts and lib/terms.ts (definitions excepted).
// Retired ("never") words are allowed nowhere. Method words are allowed only inside <ShowNumbers>…</ShowNumbers> and
// <Detailed>…</Detailed>. Exempt: tests, screens/Gallery.tsx, and lines ending `// plain-ok: <reason>`.
// Usage: node scripts/check-plain.mjs [--json]. Exit 1 on any hit.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const appDir = join(root, 'app');
const require = createRequire(join(appDir, 'package.json'));
const ts = require('typescript');

/** §10.3, case-insensitive, whole word. */
export const NEVER = [
  'baseline', 'baselines', 'contender', 'contenders', 'candidate', 'candidates', 'bench', 'margin', 'margins', 'interval', 'intervals',
  'noise floor', 'judge only', 'judge-only', 'step-level', 'single-call', 'strata', 'stratum', 'least bad', 'eval budget', 'drift', 'drifting',
  'freshness', 'verdict', 'verdicts', 'matrix', 'cell', 'cells', 'snapshot', 'snapshots', 'label', 'labels', 'labelled', 'labelling',
  'rubric', 'rubrics', 'curation', 'curate', 'sign-off', 'signed off', 'bodies', 'fingerprint', 'replay', 'private beta', 'request access',
];
export const METHOD = [
  'FDR', 'false discovery', 'Benjamini', 'Hochberg', 'calibration', 'calibrated', 'non-inferior', 'non-inferiority', 'p-value', 'Wilson',
  'Jensen', 'divergence', 'bits', 'confidence',
];
const NEVER_RE = [/\bn=\d/i];
const METHOD_RE = [/\d+(\.\d+)?% (interval|level)/i];

const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = (w) => new RegExp(`(?<![A-Za-z0-9_-])${esc(w).replace(/ /g, '\\s+')}(?![A-Za-z0-9_-])`, 'i');
const NEVER_W = NEVER.map((w) => [w, wordRe(w)]);
const METHOD_W = METHOD.map((w) => [w, wordRe(w)]);

/** Words found in `text`; `method` true when method words count too. */
export function findWords(text, method) {
  const out = [];
  for (const [w, re] of NEVER_W) if (re.test(text)) out.push(w);
  for (const re of NEVER_RE) if (re.test(text)) out.push(re.source);
  if (method) {
    for (const [w, re] of METHOD_W) if (re.test(text)) out.push(w);
    for (const re of METHOD_RE) if (re.test(text)) out.push(re.source);
  }
  return out;
}

const REGION_TAGS = new Set(['ShowNumbers', 'Detailed']);
/** Attributes that hold code, not words. */
const CODE_ATTRS = new Set(['className', 'to', 'href', 'key', 'id', 'type', 'role', 'name', 'htmlFor', 'rel', 'target', 'method', 'src', 'path', 'mode', 'variant', 'kind']);
const TERMS_SKIP_VARS = new Set(['NEVER_TERMS', 'METHOD_TERMS']);

function walkDir(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walkDir(p, out);
    else out.push(p);
  }
  return out;
}

export function listFiles() {
  const src = join(appDir, 'src');
  return walkDir(src).filter((p) => {
    const r = relative(src, p);
    if (/\.test\.tsx?$/.test(r)) return false;
    if (r === join('screens', 'Gallery.tsx')) return false;
    return r.endsWith('.tsx') || r === join('lib', 'plain.ts') || r === join('lib', 'terms.ts');
  });
}

/** Every hit in one file: { file, line, text, words }. */
export function scanFile(file) {
  const code = readFileSync(file, 'utf8');
  const lines = code.split('\n');
  const isTerms = file.endsWith(join('lib', 'terms.ts'));
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits = [];
  const check = (node, text, inRegion) => {
    const t = text.trim();
    if (!t) return;
    const lineNo = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
    if (/\/\/ plain-ok: \S/.test(lines[lineNo] ?? '')) return;
    const words = findWords(t, !inRegion);
    if (words.length) hits.push({ file: relative(root, file), line: lineNo + 1, text: t.slice(0, 160), words });
  };
  const visit = (node, inRegion) => {
    if ((ts.isJsxElement(node)) && REGION_TAGS.has(node.openingElement.tagName.getText(sf))) inRegion = true;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isJsxAttribute(node) && CODE_ATTRS.has(node.name.getText(sf))) return;
    if (ts.isJsxAttribute(node) && node.name.getText(sf).startsWith('data-')) return;
    if (isTerms && ts.isVariableDeclaration(node) && TERMS_SKIP_VARS.has(node.name.getText(sf))) return;
    if (isTerms && ts.isCallExpression(node) && node.expression.getText(sf) === 't') {
      // t(id, label, definition, tooltip, anchor): definitions are docs text.
      node.arguments.forEach((a, i) => { if (i !== 2) visit(a, inRegion); });
      return;
    }
    if (ts.isJsxText(node)) check(node, node.getText(sf), inRegion);
    else if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && /\s/.test(node.text)) check(node, node.text, inRegion);
    else if (ts.isTemplateExpression(node)) {
      const parts = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(' … ');
      if (/\s/.test(parts)) check(node, parts, inRegion);
    }
    ts.forEachChild(node, (c) => visit(c, inRegion));
  };
  visit(sf, false);
  return hits;
}

export function scanAll() {
  return listFiles().flatMap(scanFile);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const hits = scanAll();
  if (process.argv.includes('--json')) console.log(JSON.stringify(hits, null, 2));
  else for (const h of hits) console.log(`${h.file}:${h.line}  [${h.words.join(', ')}]  ${h.text}`);
  console.log(hits.length ? `check-plain: ${hits.length} hit(s)` : 'check-plain: 0 hits');
  process.exit(hits.length ? 1 : 0);
}
