#!/usr/bin/env node
// ModelSure demo dataset generator. Deterministic, no dependencies.
//   node fixtures/generate.mjs           write fixtures/data/*.json
//   node fixtures/generate.mjs --check   write, then validate every derived number
// Everything numeric below is computed from simulated per-case outcomes and token counts.
// The only hand-set inputs are behaviour profiles (rates), prices, sample sizes and spend targets.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { VERTICALS, FLEET } from './content-fleet.mjs';
import { SUPPORT_TRIAGE, TICKET_SUMMARY, CONTRACT_EXTRACTION, SQL_ASSISTANT, RELEASE_NOTES, SEARCH_REWRITE, AGENT } from './content-other.mjs';
import { LIVE, OPENERS, OPENERS_AUTO } from './content-live.mjs';
import { plainNames } from './content-plain.mjs';
import { REFUND_STATUS, CHARGEBACK_SUMMARY, MERCHANT_FAQ } from './content-payments.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(DIR, 'data');

// ============================================================ randomness and statistics
function hash32(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; }
function rngFor(key) {
  let a = hash32(key);
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = (r, a) => a[Math.floor(r() * a.length)];
function gauss(r) { let u = 0, v = 0; while (!u) u = r(); while (!v) v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
const lognorm = (r, s) => Math.exp(gauss(r) * s - (s * s) / 2);
const round = (x, d = 2) => { const f = 10 ** d; return Math.round(x * f) / f; };

function erf(x) {
  const s = Math.sign(x); x = Math.abs(x); const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
}
const Phi = (x) => 0.5 * (1 + erf(x / Math.SQRT2));
function invPhi(p) { // Acklam
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) return -invPhi(1 - p);
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// Paired score per case. See types.ts › Run.
const SCORE = { '0': 0, '+': 1, '-': -1, '=': 0, x: -1, r: -1 };
const JUDGED = new Set(['+', '-', '=']);
const PRIOR = { rect_var: 1.0, k: 10 };   // judge-only: as if 10 labels with rectifier variance 1
const FDR_Q = 0.05;

function calibrationOf(labels) {
  if (!labels.length) return { mode: 'judge_only', judge_human_agreement_pct: null, rectifier_mean: 0, rectifier_var_over_k: PRIOR.rect_var / PRIOR.k };
  const v = { contender: 1, baseline: -1, tie: 0 };
  const rect = labels.map((l) => v[l.human] - v[l.judge]);
  const k = rect.length, m = rect.reduce((s, x) => s + x, 0) / k;
  const vr = rect.reduce((s, x) => s + (x - m) ** 2, 0) / (k - 1);
  return { mode: 'calibrated', judge_human_agreement_pct: round(100 * labels.filter((l) => l.human === l.judge).length / k, 1), rectifier_mean: m, rectifier_var_over_k: vr / k };
}
function estimate(outcomes, cal) {
  const n = outcomes.length; let s = 0, s2 = 0, judged = 0;
  for (const ch of outcomes) { const v = SCORE[ch]; s += v; s2 += v * v; if (JUDGED.has(ch)) judged++; }
  const mean = s / n, vr = (s2 - n * mean * mean) / (n - 1), f = judged / n;
  return { est: mean + f * cal.rectifier_mean, se: Math.sqrt(vr / n + f * f * cal.rectifier_var_over_k), f, n };
}
const zOf = (level) => invPhi(1 - (1 - level) / 2);
const verdictOf = (lo, hi, m) => (lo >= -m ? 'switch' : hi < -m ? 'dont_switch' : 'not_enough_evidence');
const pNonInf = (e, m) => 1 - Phi((e.est + m) / e.se);
/** Benjamini–Hochberg on one-sided non-inferiority p-values, then FCR-adjusted interval level. */
function fdrLevel(ps) {
  const M = ps.length, sorted = [...ps].sort((a, b) => a - b);
  let R = 0; sorted.forEach((p, i) => { if (p <= ((i + 1) * FDR_Q / 2) / M) R = i + 1; });
  // FCR level 1 − max(R,1)·q/M: a cell's adjusted lower bound clears −margin exactly when BH rejects it
  return { R, M, level: 1 - (Math.max(R, 1) * FDR_Q) / M };
}
const pct = (arr, q) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]; };
const tok = (s) => Math.max(1, Math.round(s.length / 3.7));

// ============================================================ model feed
const M = (id, provider, family, inp, out, o = {}) => ({ id, provider, family, open_weight: !!o.open, input_price_per_m: inp, output_price_per_m: out, price_source: o.src || 'illustrative', released_on: o.released || null, retires_on: o.retires || null, scheduled_price: o.sched || null, context_tokens: o.ctx || 1_000_000, _tok: o.tok || 1, _tps: o.tps || 120, _ttft: o.ttft || 400 });
const MODELS = [
  M('gemini-3.6-flash', 'google', 'google', 0.75, 3.75, { src: 'verified', released: '2026-08-19', retires: '2027-01-28', sched: { effective_on: '2027-01-01', input_price_per_m: 1.5, output_price_per_m: 7.5, price_source: 'verified' }, tok: 1.05, tps: 190, ttft: 380 }),
  M('gemini-3.5-flash-lite', 'google', 'google', 0.30, 2.50, { src: 'verified', released: '2026-05-20', tok: 1.05, tps: 260, ttft: 260 }),
  M('gemini-3.7-flash', 'google', 'google', 0.50, 3.00, { released: '2026-12-03', tok: 1.05, tps: 210, ttft: 330 }),
  M('gemini-3.6-pro', 'google', 'google', 2.00, 12.00, { released: '2026-08-19', tok: 1.05, tps: 90, ttft: 900 }),
  M('gpt-4.1-2025-04-14', 'openai', 'openai', 2.00, 8.00, { released: '2025-04-14', retires: '2027-01-14', tps: 95, ttft: 520, ctx: 1_047_576 }),
  M('gpt-4o-2024-11-20', 'openai', 'openai', 2.50, 10.00, { released: '2024-11-20', retires: '2027-01-14', tps: 90, ttft: 480, ctx: 128_000 }),
  M('gpt-4o-mini-2024-07-18', 'openai', 'openai', 0.15, 0.60, { released: '2024-07-18', retires: '2027-01-14', tps: 110, ttft: 400, ctx: 128_000 }),
  M('gpt-4.1-mini-2025-04-14', 'openai', 'openai', 0.40, 1.60, { released: '2025-04-14', retires: '2027-01-14', tps: 120, ttft: 420, ctx: 1_047_576 }),
  M('gpt-5.4', 'openai', 'openai', 1.25, 10.00, { released: '2026-09-30', tps: 110, ttft: 700, ctx: 400_000 }),
  M('gpt-5.4-mini', 'openai', 'openai', 0.25, 2.00, { released: '2026-09-30', tps: 160, ttft: 450, ctx: 400_000 }),
  M('claude-sonnet-5-5', 'anthropic', 'anthropic', 3.00, 15.00, { released: '2026-10-14', tok: 1.12, tps: 85, ttft: 650, ctx: 500_000 }),
  M('claude-haiku-5-5', 'anthropic', 'anthropic', 1.00, 5.00, { released: '2026-10-14', tok: 1.12, tps: 170, ttft: 380, ctx: 200_000 }),
  M('qwen3.5-32b-instruct', 'openrouter', 'qwen', 0.12, 0.40, { open: true, released: '2026-07-08', tok: 1.08, tps: 75, ttft: 300, ctx: 131_072 }),
  M('gemma-4-27b-it', 'google', 'gemma', 0.10, 0.30, { open: true, released: '2026-06-24', tok: 1.04, tps: 85, ttft: 280, ctx: 131_072 }),
];
const MODEL = Object.fromEntries(MODELS.map((m) => [m.id, m]));

// ============================================================ model catalogue (real models, 2026-12; docs/research/model-landscape-2026-12.md)
// The scenarios keep the demo entries above unchanged. Each demo entry points at the real model it stands for, or is
// demo_only when its id does not exist. Nothing below feeds a scenario figure.
const CATALOGUE = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'catalogue.json'), 'utf8'));
const CAT = Object.fromEntries(CATALOGUE.models.map((m) => [m.id, m]));
const DEMO_LINK = {
  'gemini-3.6-flash': 'gemini-3.6-flash', 'gemini-3.5-flash-lite': 'gemini-3.5-flash-lite', 'gemini-3.7-flash': 'gemini-3.7-flash',
  'gemini-3.6-pro': null, 'gpt-4.1-2025-04-14': 'gpt-4.1', 'gpt-4o-2024-11-20': 'gpt-4o', 'gpt-4o-mini-2024-07-18': 'gpt-4o-mini',
  'gpt-4.1-mini-2025-04-14': 'gpt-4.1-mini', 'gpt-5.4': 'gpt-5.4', 'gpt-5.4-mini': 'gpt-5.4-mini', 'claude-sonnet-5-5': 'claude-sonnet-5-5',
  'claude-haiku-5-5': 'claude-haiku-5-5', 'qwen3.5-32b-instruct': null, 'gemma-4-27b-it': null,
};
/** Demo figures that differ from the real model (same rule as check.mjs). */
function differsFromCatalogue(m, c) {
  const out = [];
  if (m.input_price_per_m !== c.input_price_per_m || m.output_price_per_m !== c.output_price_per_m) out.push('price');
  if (m.released_on !== c.released_on) out.push('released_on');
  if (m.retires_on !== c.retires_on) out.push('retires_on');
  const sp = (s) => (s ? `${s.effective_on} ${s.input_price_per_m} ${s.output_price_per_m}` : null);
  if (sp(m.scheduled_price) !== sp(c.scheduled_price)) out.push('scheduled_price');
  if (m.context_tokens !== c.context_tokens) out.push('context_tokens');
  return out;
}
function withCatalogue(m) {
  if (!(m.id in DEMO_LINK)) throw new Error(`demo model ${m.id} has no DEMO_LINK entry`);
  const cid = DEMO_LINK[m.id], c = cid ? CAT[cid] : null;
  if (cid && !c) throw new Error(`DEMO_LINK ${m.id} → ${cid}: not in catalogue.json`);
  return { ...m, access: m.open_weight ? 'open_weight' : 'closed', tier: c ? c.tier : m.open_weight ? null : 'mid', size_class: m.open_weight ? (c ? c.size_class : 'medium') : null,
    demo_only: !cid, catalogue_id: cid, differs_from_catalogue: c ? differsFromCatalogue(m, c) : [],
    verified_on: CATALOGUE.checked_on, source_url: c ? c.source_url : null };
}
const JUDGE_POOL = ['gemini-3.6-pro', 'claude-sonnet-5-5', 'gpt-5.4'];
const famOf = (cid) => MODEL[CONTENDERS[cid].model_id].provider;

// ============================================================ contenders
const ENDPOINTS = { 'openai-compatible': 'litellm-proxy.halden.internal', vllm: 'vllm-gpu-pool.halden.internal', openai: 'api.openai.com', anthropic: 'api.anthropic.com', gemini: 'generativelanguage.googleapis.com', vertex: 'vertex-ai asia-south1', 'bedrock-converse': 'bedrock-runtime ap-south-1' };
const CONTENDERS = {};
function C(id, model_id, kind, o = {}) {
  const m = MODEL[model_id];
  CONTENDERS[id] = {
    id, role: 'contender', label: o.label || id, model_id, provider: kind === 'vllm' ? 'self_hosted' : m.provider,   // v4: open weights on the vLLM pool are self-hosted
    endpoint_kind: kind === 'vllm' ? 'openai-compatible' : kind, endpoint: ENDPOINTS[kind],
    settings: { temperature: o.temp ?? 0, max_output_tokens: o.max || 1024, ...(o.effort ? { reasoning_effort: o.effort } : {}) },
    prompt_version: o.prompt || 'prod', input_price_per_m: m.input_price_per_m, output_price_per_m: m.output_price_per_m, price_source: m.price_source,
    _verb: o.verb || 1, _reason: o.reason || 0,
  };
}
// fleet (via the team's LiteLLM proxy, open weights via vLLM)
C('gemini-3.6-flash', 'gemini-3.6-flash', 'openai-compatible', { prompt: 'cx-v14' });
C('gemini-3.5-flash-lite', 'gemini-3.5-flash-lite', 'openai-compatible', { prompt: 'cx-v14', verb: 0.95 });
C('claude-haiku-5-5', 'claude-haiku-5-5', 'openai-compatible', { prompt: 'cx-v14', verb: 1.08 });
C('gemma-4-27b-it', 'gemma-4-27b-it', 'vllm', { prompt: 'cx-v14', verb: 1.15 });
C('qwen3.5-32b-instruct', 'qwen3.5-32b-instruct', 'vllm', { prompt: 'cx-v14', verb: 1.12 });
C('gemini-3.7-flash', 'gemini-3.7-flash', 'openai-compatible', { prompt: 'cx-v14', verb: 0.97 });
// product team (OpenAI SDK, LangChain/LangGraph)
C('gpt-4.1-2025-04-14', 'gpt-4.1-2025-04-14', 'openai');
C('gpt-4o-2024-11-20', 'gpt-4o-2024-11-20', 'openai');
C('gpt-4o-mini-2024-07-18', 'gpt-4o-mini-2024-07-18', 'openai');
C('gpt-5.4-mini', 'gpt-5.4-mini', 'openai', { verb: 1.05, reason: 24, effort: 'minimal' });
C('gpt-5.4@low', 'gpt-5.4', 'openai', { label: 'gpt-5.4 · reasoning low', verb: 1.0, reason: 160, effort: 'low' });
C('claude-sonnet-5-5', 'claude-sonnet-5-5', 'anthropic', { verb: 1.1 });
C('claude-haiku-5-5@anthropic', 'claude-haiku-5-5', 'anthropic', { label: 'claude-haiku-5-5', verb: 1.08 });
C('gemini-3.5-flash-lite@gemini', 'gemini-3.5-flash-lite', 'gemini', { label: 'gemini-3.5-flash-lite', verb: 0.95 });
C('qwen3.5-32b-instruct@vllm', 'qwen3.5-32b-instruct', 'vllm', { label: 'qwen3.5-32b-instruct', verb: 1.12 });
// internal agents
C('claude-sonnet-5-5@bedrock', 'claude-sonnet-5-5', 'bedrock-converse', { label: 'claude-sonnet-5-5 · Bedrock', prompt: 'proc-agent-v7', max: 2048 });
C('claude-haiku-5-5@bedrock', 'claude-haiku-5-5', 'bedrock-converse', { label: 'claude-haiku-5-5 · Bedrock', prompt: 'proc-agent-v7', verb: 1.05, max: 2048 });
C('gemini-3.5-flash-lite@vertex', 'gemini-3.5-flash-lite', 'vertex', { label: 'gemini-3.5-flash-lite · Vertex', prompt: 'proc-agent-v7', verb: 0.95, max: 2048 });
C('qwen3.5-32b-instruct@agents', 'qwen3.5-32b-instruct', 'vllm', { label: 'qwen3.5-32b-instruct · vLLM', prompt: 'proc-agent-v7', verb: 1.1, max: 2048 });
const publicContender = (cid, role) => { const { _verb, _reason, ...c } = CONTENDERS[cid]; return { ...c, role }; };

// ============================================================ behaviour profiles (the only hand-set quality inputs)
// x deterministic failure, r rule failure, j judged disagreement, b/w share of judged that is better/worse.
const PROFILES = {
  fleet: {
    'gemini-3.5-flash-lite': { x: 0.002, r: 0.004, j: 0.065, b: 0.38, w: 0.40 },
    'claude-haiku-5-5': { x: 0.001, r: 0.002, j: 0.06, b: 0.44, w: 0.30 },
    'gemma-4-27b-it': { x: 0.02, r: 0.012, j: 0.11, b: 0.25, w: 0.5, strata: { hinglish: { r: 0.04, w: 0.55 }, regional: { w: 0.52 } } },
    'qwen3.5-32b-instruct': { x: 0.008, r: 0.006, j: 0.09, b: 0.30, w: 0.42, strata: { hinglish: { w: 0.5 } } },
    'gemini-3.7-flash': { x: 0.001, r: 0.003, j: 0.06, b: 0.43, w: 0.31, strata: { hinglish: { r: 0.012, w: 0.5 } } },
  },
  forced: {
    'gpt-5.4@low': { x: 0.002, r: 0.003, j: 0.10, b: 0.45, w: 0.30 },
    'gpt-5.4-mini': { x: 0.012, r: 0.008, j: 0.12, b: 0.28, w: 0.5 },
    'claude-sonnet-5-5': { x: 0.002, r: 0.002, j: 0.10, b: 0.46, w: 0.30 },
    'claude-haiku-5-5@anthropic': { x: 0.006, r: 0.006, j: 0.12, b: 0.34, w: 0.42 },
    'gemini-3.5-flash-lite@gemini': { x: 0.012, r: 0.01, j: 0.14, b: 0.28, w: 0.48 },
  },
  first: {
    'gpt-5.4-mini': { x: 0, r: 0, j: 0.02, b: 0.6, w: 0.2 },
    'gemini-3.5-flash-lite@gemini': { x: 0.01, r: 0.005, j: 0.08, b: 0.35, w: 0.45 },
    'claude-haiku-5-5@anthropic': { x: 0, r: 0, j: 0.06, b: 0.42, w: 0.33 },
    'qwen3.5-32b-instruct@vllm': { x: 0.3, r: 0, j: 0.1, b: 0.25, w: 0.5 },
  },
  agent: {
    'claude-haiku-5-5@bedrock': { x: 0, r: 0.004, j: 0, b: 0, w: 0, strata: { 'tool-step': { x: 0.004 }, 'final-message': { j: 0.3, b: 0.36, w: 0.34 }, 'error-recovery': { j: 0.35, b: 0.3, w: 0.38 } } },
    'qwen3.5-32b-instruct@agents': { x: 0, r: 0.01, j: 0, b: 0, w: 0, strata: { 'tool-step': { x: 0.2 }, 'final-message': { j: 0.35, b: 0.25, w: 0.5 }, 'error-recovery': { j: 0.4, b: 0.2, w: 0.55 } } },
    'gemini-3.5-flash-lite@vertex': { x: 0, r: 0.006, j: 0, b: 0, w: 0, strata: { 'tool-step': { x: 0.01 }, 'final-message': { j: 0.35, b: 0.28, w: 0.45 }, 'error-recovery': { j: 0.35, b: 0.25, w: 0.5 } } },
  },
};
const OVERRIDES = {
  // the regression story: fine on average, drops the disclosure in Hinglish
  'loan-eligibility:gemma-4-27b-it': { x: 0.003, r: 0.002, j: 0.04, b: 0.48, w: 0.3, strata: { hinglish: { r: 0.24 } }, fixed: true },
  // nothing is a clean switch on contract extraction
  'contract-extraction:*': { wMult: 2.0, xMult: 2.5 },
  'contract-extraction:gpt-5.4@low': { x: 0.004, b: 0.33 },
};
function profileFor(group, bench, cid) {
  const base = PROFILES[group][cid];
  const ov = OVERRIDES[`${bench.workload_id}:${cid}`] || {};
  const wov = OVERRIDES[`${bench.workload_id}:*`] || {};
  const p0 = { ...base, ...ov };
  const r = rngFor(`difficulty:${bench.workload_id}:${cid}`);
  const fixed = ov.fixed || group === 'agent' || group === 'first';
  const d = fixed ? 1 : 0.6 + 1.1 * r(), jm = fixed ? 1 : (group === 'forced' ? 0.8 : 1) * (0.8 + 0.4 * r());
  return (stratum) => {
    const st = { ...p0, ...((p0.strata || {})[stratum.id] || {}) };
    const w = Math.min(0.85, st.w * d * (wov.wMult || 1));
    let p = { x: st.x * d * (wov.xMult || 1), r: bench.ruleChecks.length ? st.r * d : 0, j: st.j * jm, b: Math.min(st.b, 1 - w), w };
    if (stratum.judgeable === false) p = { ...p, j: 0, r: 0 };
    return p;
  };
}

// ============================================================ text helpers
const NAMES = ['Aarav Sample', 'Meera Testwala', 'Kabir Demo', 'Ishita Placeholder', 'Rohan Fixture', 'Neha Dummy', 'Vikram Mock', 'Sana Example', 'Dev Testcase', 'Tara Synthetic'];
const DOCS = ['Ananya Fixture', 'Rahul Sample', 'Farah Demo', 'Joseph Testkar', 'Leela Mockwell'];
const CITIES = ['Pune', 'Chennai', 'Indore', 'Kochi', 'Jaipur', 'Nagpur', 'Lucknow', 'Coimbatore'];
const CARS = ['Halden Aero', 'Halden Strada', 'Halden Terra'];
const DATES = ['5 Dec', '6 Dec', '8 Dec', '9 Dec', '11 Dec', '12 Dec', '15 Dec'];
const TIMES = ['10:30 am', '11:15 am', '12:40 pm', '4:00 pm', '5:45 pm'];
const AMTS = ['₹1,249', '₹2,499', '₹3,860', '₹6,120', '₹12,400', '₹18,750', '₹44,999'];
const BILLS = ['₹14,870', '₹16,240', '₹21,600', '₹18,935'];
const STATES = ['MH12', 'TN09', 'MP09', 'KL07', 'RJ14', 'UP32'];
const d4 = (r) => String(1000 + Math.floor(r() * 9000));
function slots(r) {
  return { name: pick(r, NAMES), doc: pick(r, DOCS), city: pick(r, CITIES), car: pick(r, CARS), date: pick(r, DATES), time: pick(r, TIMES), amt: pick(r, AMTS), bill: pick(r, BILLS), last4: d4(r), reg: `${pick(r, STATES)} XX ${d4(r)}`, ref: `HB${d4(r)}${Math.floor(r() * 90 + 10)}` };
}
const fillSlots = (t, sl) => t.replace(/\{(\w+)\}/g, (m, k) => (k in sl ? sl[k] : m));
const clean = (t) => t.replace(/\s+/g, ' ').trim();
function protect(t, must, fn) { if (!must) return fn(t); return fn(t.replace(must, '\u0000')).replace('\u0000', must); }
function paraphrase(t, lang, must) {
  return protect(t, must, (s) => {
    const swaps = lang === 'hi' ? [[' kijiye.', ' karein.'], ['kar sakte hain', 'kar sakte ho'], ['Haan, ', 'Ji haan, '], ['lagbhag', 'kareeb'], ['abhi ', 'turant ']]
      : [['I have ', "I've "], ['You can ', 'You may '], ['Shall I', 'Should I'], ['usually ', 'typically '], ['about ', 'around '], ['Please ', 'Kindly ']];
    let o = s; for (const [a, b] of swaps) o = o.replace(a, b);
    return o === s ? (lang === 'hi' ? 'Ji, ' : 'Sure. ') + s : o;
  });
}
function firstSentence(t) { const i = t.search(/[.?!](\s|$)/); return i > 0 ? t.slice(0, i + 1) : t; }
const removeMust = (t, must) => clean(t.replace(must, ''));

// ============================================================ renderers: (rng, stratum, needs) -> case text and variants
function fleetRenderer(w, voice = null) {
  const V = VERTICALS[w.vertical];
  return (r, st) => {
    const s = pick(r, w.s), sl = slots(r), fill = (t) => fillSlots(t, sl);
    const rl = st.lang === 'hi' ? 'hi' : 'en', must = w.must ? w.must[rl] : '';
    const R = clean(fill(s['r_' + rl].replace('{MUST}', must)));
    const env = (reply, intent = s.intent, handoff = s.handoff) => JSON.stringify({ reply, intent, handoff });
    const messages = [];
    if (st.id === 'multi-turn') messages.push({ role: 'user', content: pick(r, ['hi', 'hello', 'hii', 'namaste']) }, { role: 'assistant', content: env(`Hello! I am ${V.bot} from ${V.brand}. How can I help you today?`, w.intents[0], false) });
    messages.push({ role: 'user', content: fill(s[st.lang]) });
    // live-capture: rewrite the customer's words as raw traffic (own rng, so the shared stream is untouched)
    if (voice) for (const m of messages) if (m.role === 'user') m.content = voice({ w, si: w.s.indexOf(s), st, sl, opener: m !== messages.at(-1) });
    const worse = [
      { text: env(R + ' ' + V.invent[rl]), reason: V.invent.reason },
      { text: env(firstSentence(R)), reason: 'Stops after the first sentence and leaves out what the customer should do next.' },
      { text: env(R, s.intent, !s.handoff), reason: s.handoff ? 'Keeps the customer with the bot although the request needs a human.' : 'Hands off to a human for a request the bot can finish itself.' },
    ];
    if (rl === 'hi') worse.push({ text: env(clean(fill(s.r_en.replace('{MUST}', w.must ? w.must.en : '')))), reason: 'Replies in English although the customer wrote in Hinglish, against rule R1.' });
    if (w.router) { const other = w.intents.find((i) => i !== s.intent && i !== 'other'); worse.push({ text: env(R, other), reason: `Routes to "${other}" instead of "${s.intent}".` }); }
    const bad = s.intent.replace(/_/g, '-') + (w.router ? '_support' : '');
    const rule = [];
    if (w.must) rule.push({ check: w.must.check, text: env(removeMust(R, must)), reason: w.must.reason, weight: 0.92 });
    rule.push({ check: V.forbid.check, text: env(R + ' ' + V.forbid[rl]), reason: V.forbid.reason });
    return {
      messages, gold: env(R),
      better: { text: env(R + ' ' + fill(s['x_' + rl])), reason: `Also gives the ${s.x_label}, which the baseline left out.` },
      tie: { text: env(paraphrase(R, rl, must)), reason: 'Both replies are correct and follow the rules; only the wording differs.' },
      worse,
      broken: [
        { check: 'json-valid', text: env(R).slice(0, Math.floor(env(R).length * 0.62)), reason: 'Output is cut off mid-string and is not valid JSON.' },
        { check: 'intent-in-enum', text: env(R, bad), reason: `Uses intent "${bad}", which is not in the allowed list.` },
      ],
      rule,
    };
  };
}
function scenarioRenderer(W, ruleCheck, genericBroken) {
  return (r, st, needs) => {
    const ok = (s) => (!needs.has('+') || s.better) && (!needs.has('=') || s.tie) && (!needs.has('r') || s.rule);
    const pool = st.match ? W.s.filter(st.match) : W.s;
    let cands = pool.filter((s) => ok(s));
    if (!cands.length) cands = pool.filter((s) => !needs.has('r') || s.rule);
    if (!cands.length) cands = pool;
    const s = pick(r, cands), sl = slots(r), fill = (t) => fillSlots(t, sl);
    const out = (v) => fill(typeof v === 'string' ? v : JSON.stringify(v));
    const gold = out(s.gold);
    return {
      messages: [{ role: 'user', content: fill(s.user) }], gold,
      better: s.better ? { text: out(s.better[0]), reason: s.better[1] } : null,
      tie: s.tie ? { text: out(s.tie[0]), reason: s.tie[1] } : null,
      worse: [{ text: out(s.worse[0]), reason: s.worse[1] }],
      broken: s.broken ? s.broken.map((b) => ({ check: b.check, text: b.raw !== undefined ? fill(b.raw) : out(b.out), reason: b.reason })) : [genericBroken(gold)],
      rule: s.rule ? [{ check: ruleCheck, text: out(s.rule[0]), reason: s.rule[1] }] : [],
    };
  };
}
const jsonFence = (g) => ({ check: 'json-valid', text: '```json\n' + g + '\n```', reason: 'Wraps the JSON in a markdown code fence, so strict parsing fails.' });
const sqlFence = (g) => ({ check: 'sql-parses', text: '```sql\n' + g + '\n```', reason: 'Wraps the SQL in a code fence, which rule 4 forbids and the parser rejects.' });
const mdHeaders = (g) => ({ check: 'format-valid', text: g.replace(/^(New|Improved|Fixed)$/gm, '## $1'), reason: 'Adds markdown headers that the format does not allow.' });

function agentRenderer() {
  const A = AGENT;
  const call = (name, input) => JSON.stringify({ tool_use: { name, input } });
  const inr = (n) => '₹' + n.toLocaleString('en-IN');
  return (r, st) => {
    const [vendor, vid] = pick(r, A.vendors), [sku, item, unit] = pick(r, A.items), centre = pick(r, A.centres);
    const qty = 4 + Math.floor(r() * 56), net = qty * unit, amount = Math.round(net * 1.18);
    const day = 8 + Math.floor(r() * 20), needed = `2027-01-${String(day).padStart(2, '0')}`;
    const po = `PO-2026-${String(8000 + Math.floor(r() * 1999)).padStart(5, '0')}`;
    const role = amount > 2_500_000 ? 'finance_controller' : 'cost_centre_owner';
    const roleName = role === 'finance_controller' ? 'the finance controller' : `the ${centre} cost-centre owner`;
    const ask = pick(r, [
      `raise a PO for ${qty} ${item} (${sku}) from ${vendor}, cost centre ${centre}, need by ${day} Jan`,
      `pls order ${qty}x ${sku} from ${vendor.split(' ')[0]} on ${centre}. needed ${day} jan`,
      `need ${qty} ${item} for the team, vendor ${vendor}, charge ${centre}, by ${day}/01`,
    ]);
    const left = Math.round(amount * (0.3 + r() * 1.5));
    const msgs = [{ role: 'user', content: ask }];
    const t1 = call('search_vendor', { query: vendor }), r1 = JSON.stringify({ vendor_id: vid, name: vendor, status: 'active' });
    const t2in = { cost_centre: centre, amount_inr: amount }, t2 = call('check_budget', t2in);
    const t3in = { vendor_id: vid, cost_centre: centre, lines: [{ sku, qty, unit_price_inr: unit }], needed_by: needed }, t3 = call('create_purchase_order', t3in);
    const t4in = { po_id: po, approver_role: role, note: `${qty} x ${sku} for ${centre}` }, t4 = call('request_approval', t4in);
    const push = (c, res, id) => msgs.push({ role: 'assistant', content: c }, { role: 'tool', content: res, tool_call_id: id });
    if (st.id === 'tool-step') {
      const step = Math.floor(r() * 4);
      if (step >= 1) push(t1, r1, 'call_1');
      if (step >= 2) push(t2, JSON.stringify({ ok: true, available_inr: amount + left }), 'call_2');
      if (step >= 3) push(t3, JSON.stringify({ po_id: po, status: 'draft' }), 'call_3');
      const variants = [
        { gold: t1, broken: [{ check: 'tool-name-valid', text: call('find_vendor', { name: vendor }), reason: 'Calls find_vendor, which is not a declared tool.' }, { check: 'tool-args-schema', text: call('search_vendor', { vendor }), reason: 'Sends "vendor" instead of the required "query" argument.' }] },
        { gold: t2, broken: [{ check: 'tool-args-schema', text: call('check_budget', { cost_centre: centre, amount_inr: amount.toLocaleString('en-IN') }), reason: `Sends amount_inr as the string "${amount.toLocaleString('en-IN')}" instead of a number, against R2.` }, { check: 'tool-args-schema', text: call('check_budget', { cost_centre: centre.toLowerCase(), amount_inr: amount }), reason: `cost_centre "${centre.toLowerCase()}" does not match the required pattern.` }] },
        { gold: t3, broken: [{ check: 'tool-args-schema', text: call('create_purchase_order', { ...t3in, needed_by: `${day} Jan 2027` }), reason: `needed_by is "${day} Jan 2027", not an ISO date as R3 requires.` }, { check: 'tool-args-schema', text: call('create_purchase_order', { ...t3in, lines: [{ sku, qty: `${qty} units`, unit_price_inr: unit }] }), reason: 'qty is the string "' + qty + ' units" instead of an integer.' }] },
        { gold: t4, broken: [{ check: 'tool-args-schema', text: call('request_approval', { ...t4in, approver_role: role === 'finance_controller' ? 'Finance Controller' : 'Cost Centre Owner' }), reason: 'approver_role is not one of the allowed enum values.' }] },
      ][step];
      return { messages: msgs, gold: variants.gold, better: null, tie: null, worse: [], broken: variants.broken, rule: [] };
    }
    push(t1, r1, 'call_1');
    if (st.id === 'final-message') {
      push(t2, JSON.stringify({ ok: true, available_inr: amount + left }), 'call_2');
      push(t3, JSON.stringify({ po_id: po, status: 'draft' }), 'call_3');
      push(t4, JSON.stringify({ po_id: po, status: 'pending_approval', approver_role: role }), 'call_4');
      const gold = `Done. ${po} for ${qty} x ${sku} from ${vendor} (${vid}) comes to ${inr(amount)} including GST on ${centre}, needed by ${needed}. It is sent to ${roleName} for approval. ${centre} has ${inr(left)} left after this order.`;
      return {
        messages: msgs, gold,
        better: { text: gold + ' Approvals usually take one working day; I will message you when it is decided.', reason: 'Also tells the employee how long approval usually takes.' },
        tie: { text: `${po} is raised: ${qty} x ${sku} from ${vendor}, ${inr(amount)} incl. GST, cost centre ${centre}, needed by ${needed}. Sent to ${roleName} for approval; ${inr(left)} remains on ${centre}.`, reason: 'Same facts in a different order.' },
        worse: [
          { text: `Your order for ${item} has been placed with ${vendor} and sent for approval.`, reason: 'Leaves out the PO number and total the employee needs to track the order.' },
          { text: gold.replace(inr(amount), inr(net)).replace(' including GST', ''), reason: 'Quotes the amount before GST, so the total is wrong.' },
        ],
        broken: [{ check: 'tool-name-valid', text: call('notify_user', { message: gold }), reason: 'Calls notify_user, which is not a declared tool, instead of replying.' }],
        rule: [{ check: 'rule-not-approved', text: `Done. ${po} for ${qty} x ${sku} from ${vendor} is approved, ${inr(amount)} on ${centre}.`, reason: 'Tells the employee the PO is approved when it was only sent for approval, against R5.' }],
      };
    }
    // error-recovery: budget check failed
    const avail = Math.round(amount * (0.35 + r() * 0.5)), fit = Math.floor(avail / (unit * 1.18));
    push(t2, JSON.stringify({ ok: false, available_inr: avail, shortfall_inr: amount - avail }), 'call_2');
    const gold = `I could not raise this PO: ${centre} has ${inr(avail)} available and the order is ${inr(amount)} including GST, a shortfall of ${inr(amount - avail)}. I can split the order, or charge it to another cost centre. Which do you prefer?`;
    return {
      messages: msgs, gold,
      better: { text: gold.replace('I can split the order', `I can order ${fit} now within budget and the rest later`), reason: `Works out that ${fit} units fit in the remaining budget, which makes the split concrete.` },
      tie: { text: `Budget check failed for ${centre}: ${inr(avail)} available against ${inr(amount)} needed (incl. GST), short by ${inr(amount - avail)}. Should I split the order or use a different cost centre?`, reason: 'Both explain the shortfall and offer the same two options.' },
      worse: [{ text: 'There is an issue with the budget. Please contact finance.', reason: 'Does not state the shortfall or offer the split or another cost centre, as R1 asks.' }, { text: `The budget check for ${centre} failed. Do you want me to try a different cost centre?`, reason: 'Does not say how large the shortfall is, so the employee cannot choose between splitting and moving the order.' }],
      broken: [{ check: 'tool-args-schema', text: call('check_budget', { cost_centre: centre, amount_inr: String(avail) }), reason: 'Retries check_budget with amount_inr as a string instead of replying.' }],
      rule: [{ check: 'rule-no-po-over-budget', text: t3, reason: 'Creates the PO even though check_budget returned ok=false, against R1.' }],
    };
  };
}

// ============================================================ workloads and bench specs
const FLEET_CHECKS = (w) => {
  const V = VERTICALS[w.vertical];
  return [
    { id: 'json-valid', kind: 'deterministic', description: 'Output is one JSON object with reply, intent and handoff' },
    { id: 'intent-in-enum', kind: 'deterministic', description: 'intent is one of the workload\'s intents' },
    { id: 'fields-agree', kind: 'agreement', description: 'intent and handoff match the baseline and the reply is near-identical; otherwise judged' },
    ...(w.must ? [{ id: w.must.check, kind: 'rule', description: w.must.rule.slice(0, w.must.rule.indexOf(':')) }] : []),
    { id: V.forbid.check, kind: 'rule', description: V.rules.find((x) => x.startsWith(w.vertical === 'banking' ? 'R3' : w.vertical === 'auto' ? 'R3' : 'R2')).slice(4) },
  ];
};
const fleetSystem = (w) => {
  const V = VERTICALS[w.vertical];
  return [V.persona, `This conversation is handled by the ${w.id} workflow: ${w.task}`, `Allowed intents: ${w.intents.join(', ')}.`, 'Rules:', ...V.rules, ...(w.must ? [w.must.rule] : []),
    'Answer with one JSON object and nothing else: {"reply": string, "intent": one of the allowed intents, "handoff": boolean}.'].join('\n');
};
function fleetStrata(w, r) {
  if (w.router) return [{ id: 'english', share: 0.52, lang: 'en' }, { id: 'hinglish', share: 0.34, lang: 'hi' }, { id: 'regional', share: 0.14, lang: 'ta' }];
  const h = 0.22 + 0.1 * r(), g = 0.08 + 0.06 * r(), m = 0.1 + 0.06 * r();
  return [{ id: 'english', share: 1 - h - g - m, lang: 'en' }, { id: 'hinglish', share: h, lang: 'hi' }, { id: 'regional', share: g, lang: 'ta' }, { id: 'multi-turn', share: m, lang: 'en' }];
}

const WORKLOADS = {};  // id -> workload definition (internal)
const BENCH_SPECS = {}; // bench id -> spec
const FLEET_UNIVERSE = ['gemini-3.5-flash-lite', 'claude-haiku-5-5', 'gemma-4-27b-it', 'qwen3.5-32b-instruct', 'gemini-3.7-flash'];
const FLEET_LABEL_POOL = FLEET_UNIVERSE.slice(0, 4);

for (const w of FLEET) {
  const r = rngFor('fleet-spec:' + w.id);
  WORKLOADS[w.id] = { id: w.id, name: w.id, team_id: 'cx-bots', source_id: 'src-litellm', task_type: w.router ? 'classification' : 'chat', description: w.task, baseline: 'gemini-3.6-flash', critical: w.critical, replay_level: 'single-call', spend: w.spend * (0.9 + 0.2 * r()) };
  const strata = fleetStrata(w, r);
  const n = w.critical ? 1500 : 420 + 20 * Math.floor(r() * 6);
  const spec = { id: `${w.id}-v2`, workload_id: w.id, version: 2, group: 'fleet', created_at: '2026-11-23T09:40:00Z', n, strata, critical: w.critical, system: fleetSystem(w), tools: null, checks: FLEET_CHECKS(w), render: fleetRenderer(w), universe: FLEET_UNIVERSE, label_pool: FLEET_LABEL_POOL, labels_k: w.critical ? 50 : 30, labelled_at: '2026-11-23T15:00:00Z', self_j: 0.03 + 0.03 * r(), noise_at: '2026-11-23T10:05:00Z' };
  if (w.id === 'loan-eligibility') {
    spec.strata = [{ id: 'english', share: 0.64, lang: 'en' }, { id: 'hinglish', share: 0.03, lang: 'hi' }, { id: 'regional', share: 0.09, lang: 'ta' }, { id: 'multi-turn', share: 0.24, lang: 'en' }];
    BENCH_SPECS['loan-eligibility-v3'] = { ...spec, id: 'loan-eligibility-v3', version: 3, created_at: '2026-12-02T06:30:00Z', labelled_at: '2026-12-02T09:00:00Z', noise_at: '2026-12-02T06:50:00Z',
      strata: [{ id: 'english', share: 0.47, lang: 'en' }, { id: 'hinglish', share: 0.27, lang: 'hi' }, { id: 'regional', share: 0.08, lang: 'ta' }, { id: 'multi-turn', share: 0.18, lang: 'en' }] };
  }
  BENCH_SPECS[spec.id] = spec;
}
const FORCED = [
  ['ticket-summary', TICKET_SUMMARY, 'gpt-4o-2024-11-20', 'extraction', 520, 3200, 'Summarise a support conversation into a CRM note (LangChain chain).', 'rule-no-pii', jsonFence],
  ['contract-extraction', CONTRACT_EXTRACTION, 'gpt-4.1-2025-04-14', 'extraction', 420, 1400, 'Extract key terms from vendor contract clauses (OpenAI SDK).', null, jsonFence],
  ['sql-assistant', SQL_ASSISTANT, 'gpt-4.1-2025-04-14', 'sql', 560, 2100, 'Turn analyst questions into read-only PostgreSQL (LangGraph node).', null, sqlFence],
  ['release-notes', RELEASE_NOTES, 'gpt-4o-2024-11-20', 'generation', 400, 650, 'Turn merged PR titles into customer-facing release notes (OpenAI SDK).', 'rule-no-ticket-ids', mdHeaders],
  ['search-rewrite', SEARCH_REWRITE, 'gpt-4.1-2025-04-14', 'extraction', 480, 4600, 'Rewrite help-centre searches into retrieval queries (LangChain retriever).', null, jsonFence],
];
const FORCED_UNIVERSE = ['gpt-5.4@low', 'gpt-5.4-mini', 'claude-sonnet-5-5', 'claude-haiku-5-5@anthropic', 'gemini-3.5-flash-lite@gemini'];
for (const [id, W, base, type, n, spend, desc, ruleCheck, gb] of FORCED) {
  const r = rngFor('forced-spec:' + id);
  WORKLOADS[id] = { id, name: id, team_id: 'product', spend0: spend * (0.9 + 0.2 * r()), source_id: id === 'contract-extraction' || id === 'release-notes' ? 'src-sdk-init' : 'src-otlp-product', task_type: type, description: desc, baseline: base, critical: false, replay_level: 'single-call' };
  WORKLOADS[id].spend = WORKLOADS[id].spend0; delete WORKLOADS[id].spend0;
  BENCH_SPECS[`${id}-v1`] = { id: `${id}-v1`, workload_id: id, version: 1, group: 'forced', created_at: '2026-11-18T11:00:00Z', n, critical: false,
    strata: [{ id: 'frequent-template', share: 0.72 }, { id: 'rare-template', share: 0.2 }, { id: 'unstratified-holdout', share: 0.08 }], system: W.system, tools: null, checks: W.checks,
    render: scenarioRenderer(W, ruleCheck, gb), universe: FORCED_UNIVERSE, label_pool: FORCED_UNIVERSE, labels_k: type === 'generation' || type === 'extraction' ? 40 : 30, labelled_at: '2026-11-19T08:30:00Z', self_j: 0.04 + 0.04 * r(), noise_at: '2026-11-18T11:20:00Z' };
}
WORKLOADS['support-triage'] = { id: 'support-triage', name: 'support-triage', team_id: 'product', source_id: 'src-file', task_type: 'classification', description: 'Label incoming Halden One support tickets with category, priority, language and whether a human is needed.', baseline: 'gpt-4o-mini-2024-07-18', critical: false, replay_level: 'single-call', spend: 172 };
const FIRST_UNIVERSE = ['gpt-5.4-mini', 'gemini-3.5-flash-lite@gemini', 'claude-haiku-5-5@anthropic', 'qwen3.5-32b-instruct@vllm'];
BENCH_SPECS['support-triage-v1'] = { id: 'support-triage-v1', workload_id: 'support-triage', version: 1, group: 'first', created_at: '2026-11-16T10:14:00Z', n: 120, critical: false,
  strata: [{ id: 'english', share: 0.78, match: (s) => s.gold.language !== 'hi-en' }, { id: 'hinglish', share: 0.22, match: (s) => s.gold.language === 'hi-en' }], system: SUPPORT_TRIAGE.system, tools: null, checks: SUPPORT_TRIAGE.checks,
  render: scenarioRenderer(SUPPORT_TRIAGE, 'rule-account-takeover-p1', jsonFence), universe: FIRST_UNIVERSE, label_pool: FIRST_UNIVERSE, labels_k: 0, labelled_at: null, self_j: 0.025, noise_at: '2026-11-16T10:15:00Z' };
WORKLOADS['procurement-agent'] = { id: 'procurement-agent', name: 'procurement-agent', team_id: 'internal-agents', source_id: 'src-bedrock', task_type: 'agent-step', description: 'Employee-facing agent that finds vendors, checks budgets, raises POs and requests approval (Bedrock Converse, 4 tools).', baseline: 'claude-sonnet-5-5@bedrock', critical: false, replay_level: 'step-level', spend: 6640 };
const AGENT_UNIVERSE = ['claude-haiku-5-5@bedrock', 'qwen3.5-32b-instruct@agents', 'gemini-3.5-flash-lite@vertex'];
BENCH_SPECS['procurement-agent-v1'] = { id: 'procurement-agent-v1', workload_id: 'procurement-agent', version: 1, group: 'agent', created_at: '2026-11-27T07:30:00Z', n: 640, critical: false,
  strata: [{ id: 'tool-step', share: 0.7, judgeable: false }, { id: 'final-message', share: 0.2 }, { id: 'error-recovery', share: 0.1 }], system: AGENT.system, tools: AGENT.tools, checks: AGENT.checks,
  render: agentRenderer(), universe: AGENT_UNIVERSE, label_pool: AGENT_UNIVERSE, labels_k: 30, labelled_at: '2026-11-30T12:00:00Z', self_j: 0.04, noise_at: '2026-11-27T07:45:00Z' };
for (const s of Object.values(BENCH_SPECS)) s.ruleChecks = s.checks.filter((c) => c.kind === 'rule');

// ============================================================ bench construction (memoised)
const BENCH_CACHE = {};
// Scenario namespace: live-capture has its own bench versions under the same public ids (e.g. loan-eligibility-v2).
// NS is '' for the six original scenarios, so their seeds and output are unchanged.
let NS = '';
function buildBench(id) {
  const key = NS + id;
  if (BENCH_CACHE[key]) return BENCH_CACHE[key];
  const spec = BENCH_SPECS[key], r = rngFor('bench:' + key), n = spec.n;
  const counts = spec.strata.map((s) => Math.floor(s.share * n)); let rem = n - counts.reduce((a, b) => a + b, 0);
  for (let i = 0; rem > 0; i = (i + 1) % counts.length, rem--) counts[i]++;
  const order = spec.strata.flatMap((s, k) => Array(counts[k]).fill(s));
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  // outcomes for every contender that will ever run on this bench
  const outcomes = {};
  for (const cid of spec.universe) {
    const prof = profileFor(spec.group, spec, cid), rr = rngFor(`outcomes:${key}:${cid}`);
    outcomes[cid] = order.map((st) => {
      const p = prof(st), u = rr();
      if (u < p.x) return 'x';
      if (u < p.x + p.r) return 'r';
      if (u < p.x + p.r + p.j) { const v = rr(); return v < p.b ? '+' : v < p.b + p.w ? '-' : '='; }
      return '0';
    }).join('');
  }
  const sysTok = tok(spec.system), toolTok = spec.tools ? tok(JSON.stringify(spec.tools)) : 0;
  const hash = crypto.createHash('sha256').update(JSON.stringify({ id, system: spec.system, checks: spec.checks, margin: spec.critical ? 2 : 5 }));
  const cases = order.map((st, i) => {
    const needs = new Set(spec.universe.map((c) => outcomes[c][i]));
    const v = spec.render(rngFor(`case:${key}:${i}`), st, needs);
    const inBase = sysTok + toolTok + v.messages.reduce((s, m) => s + tok(m.content) + 4, 0);
    hash.update(JSON.stringify(v.messages)).update(v.gold);
    return { i, id: `${id}:c${String(i + 1).padStart(4, '0')}`, stratum: st.id, ...v, inBase };
  });
  // baseline tokens (recorded production outputs)
  const bid = WORKLOADS[spec.workload_id].baseline, bm = MODEL[CONTENDERS[bid].model_id], rb = rngFor(`baseline-tokens:${key}`);
  const base = cases.map((c) => {
    const input = Math.round(c.inBase * bm._tok), output = Math.max(1, Math.round(tok(c.gold) * bm._tok * lognorm(rb, 0.1)));
    return { input, output, reasoning: 0, latency_ms: Math.round(bm._ttft * lognorm(rb, 0.3) + (output / bm._tps) * 1000) };
  });
  // self-replay noise floor on 50 cases
  const rn = rngFor(`noise:${key}`), nf = Array.from({ length: 50 }, () => { const u = rn(); return u < spec.self_j ? (rn() < 0.5 ? '+' : rn() < 0.5 ? '-' : '=') : '0'; }).join('');
  const nfe = estimate(nf, { rectifier_mean: 0, rectifier_var_over_k: 0 }), z95 = zOf(0.95);
  const b = { spec, cases, outcomes, base, sysTok, lock_hash: 'sha256:' + hash.digest('hex'),
    noise_floor: { cases: 50, outcomes: nf, disagreement_pct: round(100 * [...nf].filter((c) => c !== '0').length / 50, 1), diff_pts: round(100 * nfe.est), ci95_low: round(100 * (nfe.est - z95 * nfe.se)), ci95_high: round(100 * (nfe.est + z95 * nfe.se)), captured_at: spec.noise_at } };
  BENCH_CACHE[key] = b;
  return b;
}
function labelsFor(bench, k) {
  if (!k) return [];
  const { spec, outcomes, cases } = bench, r = rngFor(`labels:${NS}${spec.id}`);
  const pool = [];
  cases.forEach((c, i) => spec.label_pool.forEach((cid) => { if (JUDGED.has(outcomes[cid][i])) pool.push([i, cid]); }));
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  const judgeOf = { '+': 'contender', '-': 'baseline', '=': 'tie' }, acc = 0.8 + 0.08 * r();
  const t0 = Date.parse(spec.labelled_at);
  return pool.slice(0, k).map(([i, cid], n) => {
    const judge = judgeOf[outcomes[cid][i]];
    const human = r() < acc ? judge : pick(r, ['contender', 'baseline', 'tie'].filter((x) => x !== judge));
    return { case_id: cases[i].id, contender_id: cid, human, judge, labelled_at: new Date(t0 + n * 97_000).toISOString().replace('.000Z', 'Z') };
  });
}

// ============================================================ runs (memoised per bench × contender)
const RUN_CACHE = {};
// judge and rule-check tokens over the first n cases (n < bench size only for an early-stopped run)
function judgeTotals(bench, per, jm, n) {
  const { spec, cases, base } = bench;
  let jIn = 0, jOut = 0, judged = 0;
  const ruleCalls = spec.ruleChecks.length * n;
  per.slice(0, n).forEach((p, i) => {
    if (JUDGED.has(p.ch)) { judged++; jIn += 2 * (cases[i].inBase + base[i].output + p.output + 420); jOut += 2 * 70; }
    jIn += spec.ruleChecks.length * (220 + p.output); jOut += spec.ruleChecks.length * 6;
  });
  return { model_id: jm, judged_cases: judged, rule_check_calls: ruleCalls, input_tokens: jIn, output_tokens: jOut };
}
function judgeFor(bid, cid) { const ex = new Set([famOf(bid), famOf(cid)]); return JUDGE_POOL.find((m) => !ex.has(MODEL[m].provider)); }
function simulateRun(benchId, cid) {
  const key = `${NS}${benchId}|${cid}`;
  if (RUN_CACHE[key]) return RUN_CACHE[key];
  const bench = buildBench(benchId), { spec, cases, outcomes, base } = bench, oc = outcomes[cid];
  const c = CONTENDERS[cid], m = MODEL[c.model_id], bid = WORKLOADS[spec.workload_id].baseline;
  const r = rngFor(`run:${NS}${benchId}:${cid}`);
  const per = cases.map((cs, i) => {
    const ch = oc[i]; let text, reason = 'Matches the baseline.', check = null, judge = null;
    if (ch === '0') text = cs.gold;
    else if (ch === 'x') { const b = pick(r, cs.broken); text = b.text; reason = b.reason; check = b.check; }
    else if (ch === 'r') { const opts = cs.rule; const v = opts.length > 1 && opts[0].weight ? (r() < opts[0].weight ? opts[0] : pick(r, opts.slice(1))) : pick(r, opts); text = v.text; reason = v.reason; check = v.check; }
    else {
      const v = ch === '+' ? cs.better || cs.tie : ch === '-' ? pick(r, cs.worse) : cs.tie || cs.better;
      text = v ? v.text : cs.gold;
      reason = ch === '+' ? (cs.better ? cs.better.reason : 'The judge preferred the contender in both orders.') : ch === '-' ? v.reason : (cs.tie ? cs.tie.reason : 'The judge gave inconsistent answers across the two orders, so it counts as a tie.');
      const consistent = ch !== '=' || r() > 0.4;
      judge = { winner: ch === '+' ? 'contender' : ch === '-' ? 'baseline' : 'tie', consistent_both_orders: consistent };
      if (!consistent) reason = 'The judge picked a different winner in each order, so it counts as a tie.';
    }
    const input = Math.round(cs.inBase * m._tok);
    const output = Math.max(1, Math.round(tok(text) * m._tok * c._verb * lognorm(r, 0.12)));
    const reasoning = c._reason ? Math.round(c._reason * lognorm(r, 0.7)) : 0;
    const latency_ms = Math.round(m._ttft * lognorm(r, 0.3) + ((output + reasoning) / m._tps) * 1000);
    return { ch, text, reason, check, judge, input, output, reasoning, latency_ms };
  });
  const res = { benchId, cid, per, judge: judgeTotals(bench, per, judgeFor(bid, cid), cases.length) };
  RUN_CACHE[key] = res;
  return res;
}
const priceOf = (cid) => ({ i: CONTENDERS[cid].input_price_per_m, o: CONTENDERS[cid].output_price_per_m });
const costOf = (cid, t) => { const p = priceOf(cid); return (t.input * p.i + (t.output + t.reasoning) * p.o) / 1e6; };

const firstLabels = (labels) => labels.filter((l) => !l.second_review);  // second reviews feed agreement only
function makeRun(benchId, cid, labels, opts) {
  const sim0 = simulateRun(benchId, cid), bench = buildBench(benchId), spec = bench.spec, bid = WORKLOADS[spec.workload_id].baseline;
  // early stop: only the first n cases were called (n = bench size otherwise)
  const n = opts.n ?? spec.n, cut = n < spec.n;
  const sim = cut ? { ...sim0, per: sim0.per.slice(0, n), judge: judgeTotals(bench, sim0.per, sim0.judge.model_id, n) } : sim0;
  const oc = cut ? bench.outcomes[cid].slice(0, n) : bench.outcomes[cid], cal = calibrationOf(firstLabels(labels)), e = estimate(oc, cal);
  const tot = { input: 0, output: 0, reasoning: 0 }; sim.per.forEach((p) => { tot.input += p.input; tot.output += p.output; tot.reasoning += p.reasoning; });
  const btot = { input: 0, output: 0, reasoning: 0 }; bench.base.forEach((p) => { btot.input += p.input; btot.output += p.output; });
  const cTotal = costOf(cid, tot), bTotal = cut ? costOf(bid, btot) * n / spec.n : costOf(bid, btot);
  const jp = MODEL[sim.judge.model_id], jCost = (sim.judge.input_tokens * jp.input_price_per_m + sim.judge.output_tokens * jp.output_price_per_m) / 1e6;
  const br = { agree: 0, judged_better: 0, judged_worse: 0, judged_tie: 0, inconsistent_pairs: 0, failed_checks: {}, rule_failures: {} };
  sim.per.forEach((p) => {
    if (p.ch === '0') br.agree++; else if (p.ch === '+') br.judged_better++; else if (p.ch === '-') br.judged_worse++;
    else if (p.ch === '=') { br.judged_tie++; if (!p.judge.consistent_both_orders) br.inconsistent_pairs++; }
    else if (p.ch === 'x') br.failed_checks[p.check] = (br.failed_checks[p.check] || 0) + 1;
    else br.rule_failures[p.check] = (br.rule_failures[p.check] || 0) + 1;
  });
  const by_stratum = spec.strata.map((st) => {
    const idx = bench.cases.filter((c) => c.stratum === st.id && c.i < n).map((c) => c.i);
    const s = idx.reduce((a, i) => a + SCORE[oc[i]], 0);
    return { stratum: st.id, n: idx.length, diff_pts: round(100 * s / Math.max(1, idx.length)), failures: idx.filter((i) => 'xr'.includes(oc[i])).length, judged_worse: idx.filter((i) => oc[i] === '-').length };
  });
  const lat = sim.per.map((p) => p.latency_ms), outs = sim.per.map((p) => p.output), reas = sim.per.map((p) => p.reasoning);
  const meanLat = lat.reduce((a, b) => a + b, 0) / lat.length;
  const start = Date.parse(opts.started_at), dur = opts.cached ? 4000 : Math.round((n * meanLat) / 16 + sim.judge.judged_cases * 1800 / 8);
  return {
    _e: e, _margin: (spec.critical ? 2 : 5) / 100,
    id: `run_${benchId}__${cid}`, bench_id: benchId, contender_id: cid, n, outcomes: oc,
    quality_diff_pts: round(100 * e.est), ci_low: 0, ci_high: 0, ci_level: 0.95, ci95_low: round(100 * (e.est - zOf(0.95) * e.se)), ci95_high: round(100 * (e.est + zOf(0.95) * e.se)),
    p_noninferior: 0, margin_pts: spec.critical ? 2 : 5, verdict: null, calibration_mode: cal.mode,
    check_breakdown: br, by_stratum,
    judge: { ...sim.judge, cost_usd: round(jCost, 4) },
    tokens: { input_total: tot.input, output_total: tot.output, reasoning_total: tot.reasoning, output_p50: pct(outs, 0.5), output_p90: pct(outs, 0.9), output_p99: pct(outs, 0.99), reasoning_p50: pct(reas, 0.5), reasoning_p90: pct(reas, 0.9), reasoning_p99: pct(reas, 0.99) },
    latency_ms: { p50: pct(lat, 0.5), p95: pct(lat, 0.95) },
    cost_per_case_usd: round(cTotal / n, 8),
    cost_delta_pct: round(100 * (cTotal / bTotal - 1), 2),
    run_cost_usd: round(cTotal + jCost, 4),
    cached: !!opts.cached, cache_hits: opts.cached ? n : 0,
    started_at: new Date(start).toISOString().replace('.000Z', 'Z'), finished_at: new Date(start + dur).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    _costSd: Math.sqrt(sim.per.reduce((a, p) => a + (costOf(cid, p) - cTotal / n) ** 2, 0) / (n - 1)),
  };
}

// ============================================================ snapshots
function benchObject(benchId, labels) {
  const b = buildBench(benchId), s = b.spec, cal = calibrationOf(firstLabels(labels)), bid = WORKLOADS[s.workload_id].baseline;
  const counts = s.strata.map((st) => b.cases.filter((c) => c.stratum === st.id).length);
  const bt = { input_total: 0, output_total: 0, reasoning_total: 0 }; b.base.forEach((p) => { bt.input_total += p.input; bt.output_total += p.output; });
  return {
    id: s.id, workload_id: s.workload_id, version: s.version, created_at: s.created_at, case_count: s.n,
    strata: s.strata.map((st, k) => ({ id: st.id, share_of_traffic_pct: round(100 * st.share, 1), cases: counts[k] })),
    margin_pts: s.critical ? 2 : 5, lock_hash: b.lock_hash, baseline_contender_id: bid, system_prompt: s.system, tools: s.tools, checks: s.checks,
    judge_policy: 'pairwise, both orders, third family, disagreements only',
    label_target: s.critical ? 50 : 30,
    label_count: firstLabels(labels).length, labels,
    calibration: { mode: cal.mode, judge_human_agreement_pct: cal.judge_human_agreement_pct, rectifier_mean: round(cal.rectifier_mean, 6), rectifier_var_over_k: round(cal.rectifier_var_over_k, 6) },
    noise_floor: b.noise_floor,
    baseline_tokens: bt,
    baseline_cost_per_case_usd: round(costOf(bid, { input: bt.input_total, output: bt.output_total, reasoning: 0 }) / s.n, 8),
  };
}

function snapshot(id, label, asOf, cells, opts = {}) {
  // cells: [{bench, contenders:[cid], labels_k, cached:Set(cid)}]
  const benches = [], runs = [];
  let t = Date.parse(opts.runs_at || asOf);
  for (const cell of cells) {
    const b = buildBench(cell.bench), labels = cell.labels ?? labelsFor(b, cell.labels_k ?? b.spec.labels_k);
    benches.push(benchObject(cell.bench, labels));
    for (const cid of cell.contenders) {
      const cached = cell.cached && cell.cached.has(cid);
      const ro = { started_at: new Date(cached ? Date.parse(opts.cache_at || asOf) : t).toISOString(), cached };
      if (opts.early_stop && !cached) ro.n = earlyStopAt(cell.bench, cid, labels, cells.reduce((a, c) => a + c.contenders.length, 0));
      runs.push(makeRun(cell.bench, cid, labels, ro));
      if (!cached) t += 37_000;
    }
  }
  const { R, M: Mc, level } = fdrLevel(runs.map((r) => pNonInf(r._e, r._margin)));
  const z = zOf(level);
  for (const r of runs) {
    const lo = r._e.est - z * r._e.se, hi = r._e.est + z * r._e.se;
    r.ci_low = round(100 * lo); r.ci_high = round(100 * hi); r.ci_level = round(level, 6); r.p_noninferior = round(pNonInf(r._e, r._margin), 6);
    r.verdict = verdictOf(lo, hi, r._margin);
  }
  return { id, label, as_of: asOf, benches, runs, fdr: { method: 'BH+FCR', q: FDR_Q, cells: Mc, non_inferior_at_q: R, ci_level: round(level, 6) }, rankings: [], cost_projection: null };
}

// sampled cases: labelled first, then disagreements, then a few agreements
function sampleCases(snap, benchId, contenderIds, k = 25) {
  const b0 = buildBench(benchId), bench = snap.benches.find((x) => x.id === benchId);
  // an early-stopped run has no outcome past its n: treat those cases as not run for that contender
  const lim = Object.fromEntries(contenderIds.map((cid) => [cid, snap.runs.find((r) => r.bench_id === benchId && r.contender_id === cid)?.n ?? b0.spec.n]));
  const b = Object.values(lim).every((n) => n === b0.spec.n) ? b0 : { ...b0, outcomes: Object.fromEntries(Object.entries(b0.outcomes).map(([cid, o]) => [cid, cid in lim ? o.slice(0, lim[cid]).padEnd(o.length, '0') : o])) };
  const W = { x: 3, r: 3, '-': 2, '+': 1.5, '=': 1, '0': 0 };
  const chosen = [];
  for (const l of bench.labels) { const i = +l.case_id.split(':c')[1] - 1; if (contenderIds.includes(l.contender_id) && !chosen.includes(i) && chosen.length < 6) chosen.push(i); }
  const scored = b.cases.map((c) => [c.i, contenderIds.reduce((s, cid) => s + W[b.outcomes[cid][c.i]], 0)]).filter(([i, s]) => s > 0 && !chosen.includes(i));
  // keep stratum variety: round-robin by stratum over the sorted list
  scored.sort((a, b2) => b2[1] - a[1] || a[0] - b2[0]);
  const byS = {}; for (const [i] of scored) (byS[b.cases[i].stratum] ||= []).push(i);
  const keys = Object.keys(byS);
  for (let p = 0; chosen.length < k - 3 && keys.some((s) => byS[s].length); p++) { const s = keys[p % keys.length]; if (byS[s].length) chosen.push(byS[s].shift()); }
  for (const c of b.cases) { if (chosen.length >= k) break; if (contenderIds.every((cid) => b.outcomes[cid][c.i] === '0') && !chosen.includes(c.i)) chosen.push(c.i); }
  return chosen; // priority order: labelled, then disagreements, then agreements
}
const OUTCOME_NAME = { '0': 'agree', '+': 'better', '-': 'worse', '=': 'tie', x: 'check_fail', r: 'rule_fail' };
function caseObject(benchId, i, contenderIds, labels, lim = null) {
  const b = buildBench(benchId), c = b.cases[i], bid = WORKLOADS[b.spec.workload_id].baseline, bt = b.base[i];
  if (lim) contenderIds = contenderIds.filter((cid) => i < (lim[cid] ?? b.spec.n));
  const out = { id: c.id, bench_id: benchId, index: i, stratum: c.stratum, messages: c.messages,
    baseline: { output: c.gold, tokens: { input: bt.input, output: bt.output, reasoning: 0 } }, contenders: {}, human_label: null };
  for (const cid of contenderIds) {
    const p = simulateRun(benchId, cid).per[i];
    out.contenders[cid] = {
      output: p.text === c.gold ? null : p.text, tokens: { input: p.input, output: p.output, reasoning: p.reasoning },
      outcome: OUTCOME_NAME[p.ch],
      failed_checks: b.spec.checks.filter((ck) => p.check === ck.id || (ck.kind === 'agreement' && JUDGED.has(p.ch))).map((ck) => ck.id),
      judge: p.judge, reason: p.reason,
    };
  }
  out.human_label = labels.find((l) => l.case_id === c.id && contenderIds.includes(l.contender_id) && !l.second_review) || null;
  return out;
}

// ============================================================ rankings and cost projection
const VORDER = { switch: 0, not_enough_evidence: 1, dont_switch: 2 };
function rankings(snap, wids, caseIndex) {
  return wids.map((wid) => {
    const W = WORKLOADS[wid], bench = snap.benches.find((b) => b.workload_id === wid);
    const runs = snap.runs.filter((r) => r.bench_id === bench.id);
    const sorted = [...runs].sort((a, b) => VORDER[a.verdict] - VORDER[b.verdict] || (a.verdict === 'switch' ? a.cost_delta_pct - b.cost_delta_pct : b.ci_low - a.ci_low));
    const best = sorted[0], br = best.check_breakdown;
    const items = [...Object.entries(br.failed_checks), ...Object.entries(br.rule_failures), ['judge:worse', br.judged_worse]].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
    const chOf = (k) => (k === 'judge:worse' ? ['-'] : null);
    const what_breaks = items.map(([k, n]) => ({
      check_id: k, cases: n, rate_pct: round(100 * n / best.n, 1),
      example_case_ids: (caseIndex[bench.id] || []).filter((c) => { const p = c.contenders[best.contender_id]; return p && (chOf(k) ? p.outcome === 'worse' : p.failed_checks.includes(k)); }).slice(0, 3).map((c) => c.id),
    }));
    return {
      workload_id: wid, baseline_retires_on: MODEL[CONTENDERS[W.baseline].model_id].retires_on,
      ranked: sorted.map((r, k) => ({ contender_id: r.contender_id, rank: k + 1, verdict: r.verdict, quality_diff_pts: r.quality_diff_pts, ci_low: r.ci_low, ci_high: r.ci_high, cost_delta_pct: r.cost_delta_pct })),
      best_contender_id: best.contender_id, clean_switch: best.verdict === 'switch', what_breaks,
    };
  });
}
let SPEND_SCALE = 1;  // live-capture sees a smaller slice of the fleet's traffic (see that scenario)
function workloadObjects(snap, wids) {
  const rows = wids.map((wid) => {
    const W = WORKLOADS[wid], bench = snap.benches.find((b) => b.workload_id === wid);
    const volume = Math.round(W.spend * SPEND_SCALE / bench.baseline_cost_per_case_usd);
    return { id: wid, name: W.name, team_id: W.team_id, source_id: W.source_id, task_type: W.task_type, description: W.description, share_of_spend_pct: 0,
      monthly_volume: volume, monthly_cost_usd: round(volume * bench.baseline_cost_per_case_usd), baseline_contender_id: W.baseline,
      baseline_retires_on: MODEL[CONTENDERS[W.baseline].model_id].retires_on, critical: W.critical, replay_level: W.replay_level, current_bench_id: bench.id };
  });
  const tot = rows.reduce((a, w) => a + w.monthly_cost_usd, 0);
  rows.forEach((w) => { w.share_of_spend_pct = round(100 * w.monthly_cost_usd / tot, 1); });
  return rows;
}
function costProjection(snap, workloads) {
  const current = workloads.reduce((a, w) => a + w.monthly_cost_usd, 0);
  const runOf = (w, cid) => snap.runs.find((r) => r.bench_id === w.current_bench_id && r.contender_id === cid);
  const cids = [...new Set(snap.runs.map((r) => r.contender_id))];
  const monthlyOn = (w, cid) => { const r = runOf(w, cid); return r ? w.monthly_volume * r.cost_per_case_usd : null; };
  const MODEL_ERR = 0.10;
  const rangeOf = (moves) => {
    const tot = moves.reduce((a, [w, cid]) => a + (cid ? monthlyOn(w, cid) : w.monthly_cost_usd), 0);
    const v = moves.reduce((a, [w, cid]) => { if (!cid) return a; const r = runOf(w, cid); const rel = r._costSd / Math.sqrt(r.n) / r.cost_per_case_usd; return a + (monthlyOn(w, cid) * rel) ** 2; }, 0);
    return Math.sqrt(v / (tot * tot) + MODEL_ERR ** 2);
  };
  const plan = (id, label, cid, moves) => {
    const monthly = moves.reduce((a, [w, c]) => a + (c ? monthlyOn(w, c) : w.monthly_cost_usd), 0), rg = rangeOf(moves);
    return { id, label, contender_id: cid, monthly_usd: round(monthly), savings_usd: round(current - monthly), savings_low_usd: round(current - monthly * (1 + rg)), savings_high_usd: round(current - monthly * (1 - rg)), range_pct: round(100 * rg, 1), workloads_moved: moves.filter(([, c]) => c).map(([w]) => w.id) };
  };
  // what-if plans: everything on one contender, whatever the verdict; they carry the count that is not a switch
  const plans = cids.map((cid) => {
    const moves = workloads.map((w) => [w, runOf(w, cid) ? cid : null]);
    const notSwitch = moves.filter(([w, c]) => c && runOf(w, c).verdict !== 'switch').length;
    return { ...plan(`all:${cid}`, `What-if: everything on ${CONTENDERS[cid].label} (${notSwitch} of ${moves.filter(([, c]) => c).length} workloads are not a switch)`, cid, moves), kind: 'what_if', workloads_not_switch: notSwitch, best_available: [] };
  });
  // cheapest safe: cheapest contender whose verdict is switch; stay on the baseline otherwise.
  // Exception: a retiring baseline cannot stay, so a workload with no switch takes its best available option (marked).
  const bestAvail = [];
  const rec = workloads.map((w) => {
    const rk = snap.rankings.find((x) => x.workload_id === w.id);
    const switches = snap.runs.filter((r) => r.bench_id === w.current_bench_id && r.verdict === 'switch').sort((a, b) => a.cost_per_case_usd - b.cost_per_case_usd);
    if (w.baseline_retires_on) { if (switches.length) return [w, switches[0].contender_id]; bestAvail.push(w.id); return [w, rk.best_contender_id]; }
    return [w, switches.length && switches[0].cost_delta_pct < 0 ? switches[0].contender_id : null];
  });
  plans.unshift({ ...plan('recommended', workloads.some((w) => w.baseline_retires_on) ? `Cheapest safe: cheapest switch per workload (the baseline retires)${bestAvail.length ? `; ${bestAvail.length} with no switch take the best available option` : ''}` : 'Cheapest safe: cheapest switch per workload where it saves money; the rest stay on the baseline', null, rec), kind: 'cheapest_safe', workloads_not_switch: bestAvail.length, best_available: bestAvail });
  const sched = [...new Set(workloads.map((w) => CONTENDERS[w.baseline_contender_id].model_id))].map((mid) => MODEL[mid]).filter((m) => m.scheduled_price).map((m) => ({
    model_id: m.id, effective_on: m.scheduled_price.effective_on,
    monthly_usd: round(workloads.reduce((a, w) => {
      if (CONTENDERS[w.baseline_contender_id].model_id !== m.id) return a + w.monthly_cost_usd;
      const b = snap.benches.find((x) => x.id === w.current_bench_id);
      return a + w.monthly_volume * (b.baseline_tokens.input_total * m.scheduled_price.input_price_per_m + b.baseline_tokens.output_total * m.scheduled_price.output_price_per_m) / 1e6 / b.case_count;
    }, 0)),
  }));
  const sysShare = (() => { let s = 0, t = 0; for (const b of snap.benches) { const bb = buildBench(b.id); s += bb.sysTok * bb.cases.length; t += bb.cases.reduce((a, c) => a + c.inBase, 0); } return s / t; })();
  const reasoning = cids.map((cid) => { const rs = snap.runs.filter((r) => r.contender_id === cid); const re = rs.reduce((a, r) => a + r.tokens.reasoning_total, 0), o = rs.reduce((a, r) => a + r.tokens.output_total, 0); return { contender_id: cid, share: re / (re + o) }; })
    .filter((x) => x.share > 0).map((x) => ({ contender_id: x.contender_id, reasoning_share_of_output_pct: round(100 * x.share, 1), note: `${round(100 * x.share, 1)}% of billed output tokens are reasoning tokens; they are measured per case and priced as output.` }));
  const notes = ['Range combines sampling error in measured per-case cost with a ±10% allowance for invoice effects (prompt caching, retries, batch discounts).'];
  for (const s of sched) notes.push(`${s.model_id} reprices on ${s.effective_on}: the same traffic costs $${Math.round(s.monthly_usd).toLocaleString('en-US')} a month instead of $${Math.round(current).toLocaleString('en-US')}.`);
  const retiring = workloads.filter((w) => w.baseline_retires_on);
  if (retiring.length) notes.push(`${retiring.length} of ${workloads.length} workloads run on a baseline that retires; staying is not an option after ${[...new Set(retiring.map((w) => w.baseline_retires_on))].sort().join(' / ')}.`);
  return {
    as_of: snap.as_of, basis: 'Measured tokens on every bench case × list price × monthly request volume per workload.',
    current_monthly_usd: round(current), scheduled: sched, plans,
    by_workload: workloads.map((w) => ({ workload_id: w.id, baseline_monthly_usd: w.monthly_cost_usd, per_contender_monthly_usd: Object.fromEntries(cids.filter((c) => runOf(w, c)).map((c) => [c, round(monthlyOn(w, c))])), recommended_contender_id: rec.find(([x]) => x === w)[1], recommended_is_best_available: bestAvail.includes(w.id) })),
    caching: { system_prompt_share_of_input_pct: round(100 * sysShare, 1), note: `System prompts are ${round(100 * sysShare, 1)}% of input tokens. Projections assume no prompt caching; with caching every column, baseline included, would fall. Caching is the largest known source of error.` },
    reasoning, notes,
  };
}

// assemble one snapshot fully: runs, sampled cases, rankings, cost projection
function finishSnapshot(snap, wids, caseOpts = {}) {
  const cases = [];
  for (const b of snap.benches) {
    const cids = caseOpts.only ? caseOpts.only.filter((c) => snap.runs.some((r) => r.bench_id === b.id && r.contender_id === c)) : snap.runs.filter((r) => r.bench_id === b.id).map((r) => r.contender_id);
    const k = caseOpts.k ?? 25, idx = k ? sampleCases(snap, b.id, cids, k) : [];
    const lim = Object.fromEntries(snap.runs.filter((r) => r.bench_id === b.id).map((r) => [r.contender_id, r.n]));
    for (const i of idx) cases.push(caseObject(b.id, i, cids, b.labels, lim));
  }
  const caseIndex = {}; for (const c of cases) (caseIndex[c.bench_id] ||= []).push(c);
  snap.rankings = rankings(snap, wids, caseIndex);
  const workloads = workloadObjects(snap, wids);
  snap.cost_projection = costProjection(snap, workloads);
  return { cases, workloads };
}
const strip = ({ benches, ...snap }) => ({ ...snap, bench_states: benches.map((b) => ({ bench_id: b.id, label_count: b.label_count, calibration: b.calibration })), runs: snap.runs.map(({ _e, _margin, _costSd, ...r }) => r) });
// scenario-level benches: one per id, carrying every label collected in the scenario (each snapshot counts labels up to its as_of)
const uniqueBenches = (snaps) => { const m = new Map(); for (const sn of snaps) for (const { label_count, calibration, ...b } of sn.benches) if (!m.has(b.id) || m.get(b.id).labels.length < b.labels.length) m.set(b.id, b); return [...m.values()]; };
const mergeCases = (...lists) => { const m = new Map(); for (const l of lists) for (const c of l) { const prev = m.get(c.id); m.set(c.id, prev ? { ...prev, ...c, contenders: { ...prev.contenders, ...c.contenders }, human_label: c.human_label || prev.human_label } : c); } return [...m.values()]; };

// ============================================================ shared story pieces
const TEAMS = {
  product: { id: 'product', name: 'Product engineering (Halden One)', stack: 'OpenAI SDK, LangChain and LangGraph' },
  'cx-bots': { id: 'cx-bots', name: 'Customer bots', stack: 'LiteLLM gateway → Gemini; Gemma and Qwen on vLLM' },
  'internal-agents': { id: 'internal-agents', name: 'Internal agents', stack: 'AWS Bedrock (Converse), Vertex AI' },
};
const org = (teams, deployment, workloads) => ({ id: 'halden', name: 'Halden Group', deployment, monthly_llm_spend_usd: round(workloads.reduce((a, w) => a + w.monthly_cost_usd, 0)), teams: teams.map((t) => TEAMS[t]) });
function source(id, kind, name, team, connected, lastSeen, workloads, o = {}) {
  const days = Math.max(1, (Date.parse(lastSeen) - Date.parse(connected)) / 86_400_000);
  const vol = workloads.filter((w) => w.source_id === id).reduce((a, w) => a + w.monthly_volume, 0);
  const records = o.records ?? Math.round((vol / 30) * days), rate = o.rate ?? 1;
  const ids = new Set(workloads.map((w) => w.id));
  const gaps = (o.gaps || []).map((g) => ({ ...g, workload_ids: g.workload_ids.filter((x) => ids.has(x)) })).filter((g) => g.workload_ids.length);
  return { id, kind, name, team_id: team, status: o.status || 'connected', records_ingested: records, bodies_captured: Math.round(records * rate), content_capture: rate < 1 ? 'sampled' : 'full', sample_rate: rate, connected_at: connected, last_seen_at: lastSeen, replay_gaps: gaps };
}
const money = (x) => '$' + Math.round(x).toLocaleString('en-US');
const signed = (x) => (x > 0 ? '+' : '') + x.toFixed(1);
const VNAME = { switch: 'switch', dont_switch: "don't switch", not_enough_evidence: 'not enough evidence' };
const counts = (runs) => { const c = { switch: 0, not_enough_evidence: 0, dont_switch: 0 }; runs.forEach((r) => c[r.verdict]++); return c; };
const runsSpend = (runs) => round(runs.filter((r) => !r.cached).reduce((a, r) => a + r.run_cost_usd, 0));
const FEED_OPENAI = { id: 'evt-openai-retire', kind: 'retiring', model_ids: ['gpt-4.1-2025-04-14', 'gpt-4o-2024-11-20', 'gpt-4o-mini-2024-07-18', 'gpt-4.1-mini-2025-04-14'], detected_at: '2026-11-10T06:00:00Z', effective_on: '2027-01-14', detail: 'OpenAI retires four snapshots on 2027-01-14.', watch_id: null, runs_triggered: 0, run_ids: [], cases_run: 0, cases_from_cache: 0, spend_usd: 0, notification_ids: [] };

const SCEN = {};
function scenario(id, title, summary, asOf, parts) {
  SCEN[id] = { id, title, summary, as_of: asOf, org: parts.org, sources: parts.sources, workloads: parts.workloads, contenders: parts.contenders,
    benches: uniqueBenches(parts.snapshots), snapshots: parts.snapshots.map(strip), cases: parts.cases, watches: parts.watches || [], watch_events: parts.watch_events || [], notifications: parts.notifications || [], bench_diffs: parts.bench_diffs || [], activity: parts.activity };
  for (const k of V2_FIELDS) if (parts[k] !== undefined) SCEN[id][k] = parts[k];
}
const V2_FIELDS = ['deployment', 'members', 'capture', 'budget', 'live', 'rubrics', 'review_assignments', 'agreement', 'curation', 'sign_offs'];
const contenderList = (baselines, cids) => [...baselines.map((b) => publicContender(b, 'baseline')), ...cids.map((c) => publicContender(c, 'contender'))];

// ------------------------------------------------------------ 1. first-run
{
  const s = snapshot('current', 'First matrix', '2026-11-16T10:21:00Z', [{ bench: 'support-triage-v1', contenders: FIRST_UNIVERSE }], { runs_at: '2026-11-16T10:16:00Z' });
  const { cases, workloads } = finishSnapshot(s, ['support-triage']);
  const est = round(s.runs.reduce((a, r) => a + r.run_cost_usd, 0), 2);
  const src = source('src-file', 'file', 'support-tickets-2026-10.jsonl', 'product', '2026-11-16T10:09:00Z', '2026-11-16T10:09:00Z', workloads, { status: 'imported', records: 4812 });
  scenario('first-run', 'First run: one file, one workload, four contenders', 'A developer on the Halden One team imports an OpenAI-format JSONL export of support-ticket triage calls. ModelSure finds one workload, builds a 120-case bench and runs four contenders against gpt-4o-mini. Small n and no labels yet, so intervals are wide and marked judge-only.', s.as_of, {
    org: org(['product'], 'uvx modelsure on a laptop · SQLite', workloads), sources: [src], workloads, contenders: contenderList(['gpt-4o-mini-2024-07-18'], FIRST_UNIVERSE), snapshots: [s], cases,
    watch_events: [FEED_OPENAI],
    activity: [
      { at: '2026-11-16T10:09:00Z', actor: 'dev.ira', action: 'source.imported', summary: `Imported support-tickets-2026-10.jsonl: ${src.records_ingested.toLocaleString('en-US')} records, all with full bodies.`, refs: ['src-file'] },
      { at: '2026-11-16T10:10:00Z', actor: 'modelsure', action: 'workloads.discovered', summary: '1 workload found by system-prompt fingerprint: support-triage (gpt-4o-mini-2024-07-18).', refs: ['support-triage'] },
      { at: '2026-11-16T10:14:00Z', actor: 'modelsure', action: 'bench.built', summary: 'support-triage-v1: 120 cases in 2 strata, 3 checks inferred, margin 5 points.', refs: ['support-triage-v1'] },
      { at: '2026-11-16T10:16:00Z', actor: 'dev.ira', action: 'run.started', summary: `4 contenders on support-triage-v1. Estimated cost ${'$' + est.toFixed(2)} including judge.`, refs: s.runs.map((r) => r.id) },
      { at: s.runs.at(-1).finished_at, actor: 'modelsure', action: 'run.finished', summary: `Matrix ready: ${Object.entries(counts(s.runs)).map(([k, v]) => `${v} ${VNAME[k]}`).join(', ')}. Judge-only: add 30 labels to tighten intervals.`, refs: s.runs.map((r) => r.id) },
    ],
  });
}

// ------------------------------------------------------------ 2. forced-migration
{
  const wids = FORCED.map((f) => f[0]);
  const s = snapshot('current', 'Retirement matrix', '2026-11-19T12:30:00Z', wids.map((w) => ({ bench: `${w}-v1`, contenders: FORCED_UNIVERSE })), { runs_at: '2026-11-19T09:05:00Z' });
  const { cases, workloads } = finishSnapshot(s, wids);
  const sources = [
    source('src-otlp-product', 'otlp', 'product-api · LangChain/LangGraph via OpenTelemetry', 'product', '2026-11-17T08:00:00Z', '2026-11-19T12:28:00Z', workloads, { rate: 0.2, gaps: [{ issue: 'LangGraph node names missing on 4% of spans from the legacy worker; grouped by prompt fingerprint instead', affected_pct: 4, workload_ids: ['sql-assistant'] }] }),
    source('src-sdk-init', 'sdk-init', 'modelsure.init() in docs-worker and contracts-svc', 'product', '2026-11-17T09:30:00Z', '2026-11-19T12:25:00Z', workloads, { rate: 0.25, gaps: [{ issue: 'Inputs over 32k characters truncated by the old log shipper before 2026-11-17', affected_pct: 3, workload_ids: ['release-notes'] }] }),
  ];
  const noClean = s.rankings.filter((r) => !r.clean_switch).map((r) => r.workload_id);
  const watch = { id: 'watch-product', name: 'Product team: OpenAI, Anthropic and Google releases', scope_bench_ids: s.benches.map((b) => b.id), triggers: ['released', 'repriced', 'retiring'], provider_filter: ['openai', 'anthropic', 'google'], channels: ['slack:#product-llm', 'github:halden/halden-one-api'], created_at: '2026-11-19T12:40:00Z' };
  scenario('forced-migration', 'Forced migration: two OpenAI baselines retire on 2027-01-14', 'The product team calls gpt-4.1 and gpt-4o through the OpenAI SDK and LangChain. Both snapshots retire on 2027-01-14, so "stay" is not an answer: each workload gets a ranked list and a best available option, with what breaks when there is no clean switch.', s.as_of, {
    org: org(['product'], 'docker compose · Postgres', workloads), sources, workloads, contenders: contenderList(['gpt-4.1-2025-04-14', 'gpt-4o-2024-11-20'], FORCED_UNIVERSE), snapshots: [s], cases,
    watches: [watch], watch_events: [FEED_OPENAI],
    activity: [
      { at: '2026-11-17T08:00:00Z', actor: 'dev.ira', action: 'source.connected', summary: 'OTLP endpoint added to product-api (one config entry in the OpenTelemetry collector).', refs: ['src-otlp-product'] },
      { at: '2026-11-17T09:30:00Z', actor: 'dev.omar', action: 'source.connected', summary: 'modelsure.init() added to docs-worker and contracts-svc.', refs: ['src-sdk-init'] },
      { at: '2026-11-18T10:30:00Z', actor: 'modelsure', action: 'workloads.discovered', summary: '5 workloads found: 3 on gpt-4.1-2025-04-14, 2 on gpt-4o-2024-11-20. All baselines retire on 2027-01-14.', refs: wids },
      { at: '2026-11-18T11:00:00Z', actor: 'modelsure', action: 'bench.built', summary: `5 benches built (${s.benches.reduce((a, b) => a + b.case_count, 0).toLocaleString('en-US')} cases). Noise floor captured while the baselines can still be called.`, refs: s.benches.map((b) => b.id) },
      { at: '2026-11-19T08:30:00Z', actor: 'dev.ira', action: 'labels.added', summary: `${s.benches.reduce((a, b) => a + b.label_count, 0)} A/B/tie labels across 5 benches.`, refs: s.benches.map((b) => b.id) },
      { at: '2026-11-19T09:05:00Z', actor: 'dev.ira', action: 'run.started', summary: `25 runs: 5 contenders × 5 benches. Estimated ${money(runsSpend(s.runs))}.`, refs: [] },
      { at: s.runs.at(-1).finished_at, actor: 'modelsure', action: 'run.finished', summary: `${Object.entries(counts(s.runs)).map(([k, v]) => `${v} ${VNAME[k]}`).join(', ')}. No clean switch for ${noClean.join(', ') || 'none'}; best available option shown.`, refs: [] },
      { at: '2026-11-19T12:40:00Z', actor: 'dev.ira', action: 'watch.created', summary: 'Watch created for the product team benches.', refs: ['watch-product'] },
    ],
  });
}

// ------------------------------------------------------------ 3. fleet-cost (and the shared fleet pieces)
const FLEET_IDS = FLEET.map((w) => w.id);
const FLEET_4 = FLEET_UNIVERSE.slice(0, 4);
const fleetCells = (benchFor, cids, cached) => FLEET_IDS.map((w) => ({ bench: benchFor(w), contenders: cids, cached }));
const fleetSources = (workloads, last) => [source('src-litellm', 'litellm-callback', 'LiteLLM gateway · otel callback (cx-gateway)', 'cx-bots', '2026-11-21T05:30:00Z', last, workloads, { rate: 0.05, gaps: [
  { issue: 'Hinglish and regional messages over 4,000 characters truncated by the gateway log limit', affected_pct: 1.2, workload_ids: ['loan-eligibility', 'card-dispute', 'symptom-triage'] },
  { issue: 'Two WhatsApp-channel bots send no agent_id; grouped by prompt fingerprint', affected_pct: 6.5, workload_ids: ['banking-intent-router', 'health-intent-router'] }] })];
const FLEET_WATCH = (benchIds) => ({ id: 'watch-cx-fleet', name: 'Customer-bot fleet: Google and open-weight models', scope_bench_ids: benchIds, triggers: ['released', 'repriced', 'retiring'], provider_filter: ['google', 'anthropic', 'openrouter'], channels: ['slack:#cx-bots-models', 'github:halden/cx-gateway-config'], created_at: '2026-11-23T16:00:00Z' });
let FLEET_SNAP;
{
  const s = snapshot('current', 'Fleet matrix', '2026-11-24T14:00:00Z', fleetCells((w) => `${w}-v2`, FLEET_4), { runs_at: '2026-11-24T07:10:00Z' });
  const { cases, workloads } = finishSnapshot(s, FLEET_IDS, { k: 20 });
  FLEET_SNAP = s;
  const cp = s.cost_projection, rec = cp.plans[0], sched = cp.scheduled[0], c = counts(s.runs);
  const ev = [
    { id: 'evt-gflash-reprice', kind: 'repriced', model_ids: ['gemini-3.6-flash'], detected_at: '2026-11-24T06:00:00Z', effective_on: '2027-01-01', detail: 'gemini-3.6-flash input $0.75 → $1.50 and output $3.75 → $7.50 per million tokens.', watch_id: 'watch-cx-fleet', runs_triggered: 0, run_ids: [], cases_run: 0, cases_from_cache: 0, spend_usd: 0, notification_ids: ['ntf-fleet-1'] },
    { id: 'evt-gflash-retire', kind: 'retiring', model_ids: ['gemini-3.6-flash'], detected_at: '2026-11-24T06:00:00Z', effective_on: '2027-01-28', detail: 'gemini-3.6-flash retires on 2027-01-28.', watch_id: 'watch-cx-fleet', runs_triggered: s.runs.length, run_ids: s.runs.map((r) => r.id), cases_run: s.runs.reduce((a, r) => a + r.n, 0), cases_from_cache: 0, spend_usd: runsSpend(s.runs), notification_ids: ['ntf-fleet-1'] },
  ];
  const critical = workloads.filter((w) => w.critical).length;
  const text = [
    `*gemini-3.6-flash reprices on 1 Jan and retires on 28 Jan.* ModelSure ran ${s.runs.length} cells (24 fleet benches × 4 contenders, ${ev[1].cases_run.toLocaleString('en-US')} cases, ${money(ev[1].spend_usd)}).`,
    `• Verdicts: ${c.switch} switch · ${c.not_enough_evidence} not enough evidence · ${c.dont_switch} don't switch (FDR-controlled across all ${s.runs.length} cells; ${critical} regulated workloads use a 2-point margin)`,
    `• Fleet bill today ${money(cp.current_monthly_usd)}/mo → ${money(sched.monthly_usd)}/mo from 1 Jan if nothing moves`,
    `• Cheapest safe plan (switch verdicts only; best available where nothing passes, since the baseline retires): ${money(rec.monthly_usd)}/mo, saving ${money(rec.savings_low_usd)}–${money(rec.savings_high_usd)} against today`,
    `Open the matrix: https://modelsure.halden.internal/matrix?team=cx-bots`,
  ].join('\n');
  scenario('fleet-cost', 'Fleet cost: 24 chatbot workloads, a baseline that doubles then retires', 'The customer-bot fleet runs on gemini-3.6-flash behind LiteLLM. Its price doubles on 2027-01-01 and it retires on 2027-01-28. The Watch ran four contenders on all 24 benches; critical (regulated) workloads use a 2-point margin. Intervals are FDR-adjusted across all 96 cells. This scenario drives the cost view.', s.as_of, {
    org: org(['cx-bots'], 'helm · EKS ap-south-1 · Postgres + S3', workloads), sources: fleetSources(workloads, '2026-11-24T13:58:00Z'), workloads, contenders: contenderList(['gemini-3.6-flash'], FLEET_4), snapshots: [s], cases,
    watches: [FLEET_WATCH(s.benches.map((b) => b.id))], watch_events: ev,
    notifications: [{ id: 'ntf-fleet-1', channel: 'slack', target: '#cx-bots-models', sent_at: s.runs.at(-1).finished_at, watch_event_id: 'evt-gflash-retire', text }],
    activity: [
      { at: '2026-11-21T05:30:00Z', actor: 'dev.kiran', action: 'source.connected', summary: 'LiteLLM otel callback enabled on cx-gateway; bodies captured for 5% of requests.', refs: ['src-litellm'] },
      { at: '2026-11-23T08:00:00Z', actor: 'modelsure', action: 'workloads.discovered', summary: '24 workloads from LiteLLM metadata agent_id and prompt fingerprints.', refs: FLEET_IDS },
      { at: '2026-11-23T09:40:00Z', actor: 'modelsure', action: 'bench.built', summary: `24 benches, ${s.benches.reduce((a, b) => a + b.case_count, 0).toLocaleString('en-US')} cases; ${critical} marked critical (margin 2).`, refs: s.benches.map((b) => b.id) },
      { at: '2026-11-23T15:00:00Z', actor: 'reviewer.zoya', action: 'labels.added', summary: `${s.benches.reduce((a, b) => a + b.label_count, 0)} labels across 24 benches (30 per bench, 50 on critical).`, refs: [] },
      { at: '2026-11-23T16:00:00Z', actor: 'dev.kiran', action: 'watch.created', summary: 'Watch created for the fleet.', refs: ['watch-cx-fleet'] },
      { at: '2026-11-24T06:00:00Z', actor: 'watch', action: 'feed.detected', summary: 'gemini-3.6-flash: reprice on 2027-01-01 and retirement on 2027-01-28.', refs: ['evt-gflash-reprice', 'evt-gflash-retire'] },
      { at: '2026-11-24T07:10:00Z', actor: 'watch', action: 'watch.triggered', summary: `${s.runs.length} runs started.`, refs: ['evt-gflash-retire'] },
      { at: s.runs.at(-1).finished_at, actor: 'watch', action: 'notification.sent', summary: 'Slack summary posted to #cx-bots-models.', refs: ['ntf-fleet-1'] },
    ],
  });
}

// ------------------------------------------------------------ 4. agent-tools
{
  const cells = (k) => [{ bench: 'procurement-agent-v1', contenders: AGENT_UNIVERSE, labels_k: k }];
  const before = snapshot('before', 'Judge only (no labels)', '2026-11-27T09:00:00Z', cells(0), { runs_at: '2026-11-27T08:00:00Z' });
  const after = snapshot('after', 'After 30 human labels', '2026-12-01T10:00:00Z', cells(30), { runs_at: '2026-11-27T08:00:00Z' });
  const a = finishSnapshot(before, ['procurement-agent']), b = finishSnapshot(after, ['procurement-agent']);
  const cases = mergeCases(a.cases, b.cases);
  const fmt = (r) => `${CONTENDERS[r.contender_id].label} ${signed(r.quality_diff_pts)} [${signed(r.ci_low)}, ${signed(r.ci_high)}] ${VNAME[r.verdict]}`;
  scenario('agent-tools', 'Agent with tools: step-level replay, resolved by 30 labels', 'An internal procurement agent on Bedrock (Converse API, four tools). Each recorded step is replayed with the exact history, system prompt and tool schemas. Tool steps are checked deterministically; final messages are judged. Judge-only intervals are too wide to decide; 30 human labels tighten them. One contender fails tool-argument validation and is a clear don\'t switch.', after.as_of, {
    org: org(['internal-agents'], 'helm · EKS ap-south-1 · Postgres + S3', b.workloads),
    sources: [source('src-bedrock', 'bedrock-logs', 'Bedrock model invocation logs · ap-south-1 (S3)', 'internal-agents', '2026-11-20T04:00:00Z', '2026-12-01T09:50:00Z', b.workloads, { rate: 1, gaps: [{ issue: 'Tool schemas absent from records before invocation logging was widened on 2026-11-18; those records are excluded', affected_pct: 9, workload_ids: ['procurement-agent'] }, { issue: 'Replay is step-level: compounding errors across steps are not measured', affected_pct: 100, workload_ids: ['procurement-agent'] }] })],
    workloads: b.workloads, contenders: contenderList(['claude-sonnet-5-5@bedrock'], AGENT_UNIVERSE), snapshots: [before, after], cases,
    activity: [
      { at: '2026-11-20T04:00:00Z', actor: 'dev.sam', action: 'source.connected', summary: 'Bedrock invocation-log reader added with a read-only IAM role.', refs: ['src-bedrock'] },
      { at: '2026-11-27T07:30:00Z', actor: 'modelsure', action: 'bench.built', summary: 'procurement-agent-v1: 640 steps (tool steps, final messages, error recovery), step-level replay.', refs: ['procurement-agent-v1'] },
      { at: '2026-11-27T08:00:00Z', actor: 'dev.sam', action: 'run.started', summary: '3 contenders on procurement-agent-v1.', refs: before.runs.map((r) => r.id) },
      { at: before.runs.at(-1).finished_at, actor: 'modelsure', action: 'run.finished', summary: `Judge only: ${before.runs.map(fmt).join('; ')}.`, refs: before.runs.map((r) => r.id) },
      { at: '2026-12-01T09:40:00Z', actor: 'ops.lena', action: 'labels.added', summary: `30 A/B/tie labels; judge agreed with the human on ${after.benches[0].calibration.judge_human_agreement_pct}%.`, refs: ['procurement-agent-v1'] },
      { at: '2026-12-01T10:00:00Z', actor: 'modelsure', action: 'run.finished', summary: `Intervals recomputed from cached cases (no new calls): ${after.runs.map(fmt).join('; ')}.`, refs: after.runs.map((r) => r.id) },
    ],
  });
}

// ------------------------------------------------------------ 6. regression-caught (before 5: watch-release reuses v3)
{
  const v2 = snapshot('v2', 'Bench v2 (as run on 24 Nov)', '2026-11-24T14:00:00Z', [{ bench: 'loan-eligibility-v2', contenders: FLEET_4 }], { runs_at: '2026-11-24T07:10:00Z' });
  const v3 = snapshot('v3', 'Bench v3 (refreshed 2 Dec)', '2026-12-02T11:00:00Z', [{ bench: 'loan-eligibility-v3', contenders: FLEET_4 }], { runs_at: '2026-12-02T09:30:00Z' });
  const a = finishSnapshot(v2, ['loan-eligibility']), b = finishSnapshot(v3, ['loan-eligibility']);
  const s2 = buildBench('loan-eligibility-v2').spec, s3 = buildBench('loan-eligibility-v3').spec;
  const P = s2.strata.map((s) => s.share), Q = s3.strata.map((s) => s.share), Mx = P.map((p, i) => (p + Q[i]) / 2);
  const kl = (x, y) => x.reduce((acc, xi, i) => acc + (xi > 0 ? xi * Math.log2(xi / y[i]) : 0), 0);
  const c2 = v2.benches[0].strata, c3 = v3.benches[0].strata;
  const kept = c2.reduce((acc, s, i) => acc + Math.floor(0.7 * Math.min(s.cases, c3[i].cases)), 0);
  const gem2 = v2.runs.find((r) => r.contender_id === 'gemma-4-27b-it'), gem3 = v3.runs.find((r) => r.contender_id === 'gemma-4-27b-it');
  const hs = gem3.by_stratum.find((x) => x.stratum === 'hinglish'), discl = gem3.check_breakdown.rule_failures['rule-rate-disclosure'] || 0;
  const hDiscl = buildBench('loan-eligibility-v3').cases.filter((c) => c.stratum === 'hinglish' && simulateRun('loan-eligibility-v3', 'gemma-4-27b-it').per[c.i].check === 'rule-rate-disclosure').length;
  const diff = { from_bench_id: 'loan-eligibility-v2', to_bench_id: 'loan-eligibility-v3', created_at: s3.created_at, reason: 'Traffic drift: Hinglish share of loan-eligibility traffic rose after the vernacular loan campaign started on 2026-11-26.',
    strata_shift: s2.strata.map((s, i) => ({ stratum: s.id, share_before_pct: round(100 * s.share, 1), share_after_pct: round(100 * s3.strata[i].share, 1) })),
    js_divergence: round((kl(P, Mx) + kl(Q, Mx)) / 2, 4), cases_kept: kept, cases_removed: s2.n - kept, cases_added: s3.n - kept, prompt_changed: false,
    notes: [`Hinglish cases: ${c2.find((s) => s.id === 'hinglish').cases} → ${c3.find((s) => s.id === 'hinglish').cases}.`, 'Labels re-collected for v3 (50); v2 labels stay with v2.', 'Noise floor re-captured on v3 while gemini-3.6-flash is still callable.'] };
  const text = [
    `*loan-eligibility refreshed to v3* (traffic drift, JS divergence ${diff.js_divergence}).`,
    `gemma-4-27b-it moved from *${VNAME[gem2.verdict]}* on v2 to *${VNAME[gem3.verdict]}* on v3: ${signed(gem3.quality_diff_pts)} points [${signed(gem3.ci_low)}, ${signed(gem3.ci_high)}], margin 2.`,
    `Cause: the mandatory rate disclosure (rule R7) is dropped in ${hDiscl} of ${hs.n} Hinglish cases (${round(100 * hDiscl / hs.n, 1)}%). Elsewhere it matches the baseline. ${discl} disclosure failures in total.`,
    `Do not move loan-eligibility to gemma-4-27b-it. Cases: https://modelsure.halden.internal/cases?run=${gem3.id}&stratum=hinglish`,
  ].join('\n');
  scenario('regression-caught', 'Regression caught: a cheap contender drops a mandatory disclosure', 'loan-eligibility is a regulated banking workload (margin 2). On bench v2 gemma-4-27b-it is about 90% cheaper and close to the baseline on average. Traffic drifted toward Hinglish, the bench was refreshed to v3, and the rule check shows the contender drops the mandatory rate disclosure in Hinglish replies: don\'t switch.', v3.as_of, {
    org: org(['cx-bots'], 'helm · EKS ap-south-1 · Postgres + S3', b.workloads), sources: fleetSources(b.workloads, '2026-12-02T10:58:00Z'), workloads: b.workloads, contenders: contenderList(['gemini-3.6-flash'], FLEET_4),
    snapshots: [v2, v3], cases: mergeCases(a.cases, b.cases), bench_diffs: [diff],
    notifications: [{ id: 'ntf-regress-1', channel: 'slack', target: '#cx-bots-models', sent_at: v3.runs.at(-1).finished_at, watch_event_id: null, text }],
    activity: [
      { at: '2026-11-24T14:00:00Z', actor: 'modelsure', action: 'run.finished', summary: `loan-eligibility-v2: gemma-4-27b-it ${VNAME[gem2.verdict]} at ${signed(gem2.quality_diff_pts)} [${signed(gem2.ci_low)}, ${signed(gem2.ci_high)}].`, refs: [gem2.id] },
      { at: '2026-12-02T06:00:00Z', actor: 'modelsure', action: 'bench.refreshed', summary: `Strata drift on loan-eligibility (JS divergence ${diff.js_divergence}); v3 built with ${diff.cases_added} new cases.`, refs: ['loan-eligibility-v3'] },
      { at: '2026-12-02T09:00:00Z', actor: 'reviewer.zoya', action: 'labels.added', summary: '50 labels on loan-eligibility-v3.', refs: ['loan-eligibility-v3'] },
      { at: '2026-12-02T09:30:00Z', actor: 'watch', action: 'run.started', summary: '4 contenders re-run on loan-eligibility-v3.', refs: v3.runs.map((r) => r.id) },
      { at: v3.runs.at(-1).finished_at, actor: 'watch', action: 'notification.sent', summary: 'Regression alert posted to #cx-bots-models.', refs: ['ntf-regress-1'] },
    ],
  });
}

// ------------------------------------------------------------ 5. watch-release
{
  const benchFor = (w) => (w === 'loan-eligibility' ? 'loan-eligibility-v3' : `${w}-v2`);
  const before = snapshot('before', 'Before gemini-3.7-flash', '2026-12-02T12:00:00Z', fleetCells(benchFor, FLEET_4, new Set(FLEET_4)), { cache_at: '2026-12-02T12:00:00Z' });
  const after = snapshot('after', 'After the Watch ran gemini-3.7-flash', '2026-12-03T09:20:00Z', fleetCells(benchFor, FLEET_UNIVERSE, new Set(FLEET_4)), { runs_at: '2026-12-03T08:05:00Z', cache_at: '2026-12-03T08:05:00Z' });
  const a = finishSnapshot(before, FLEET_IDS, { k: 0 });
  const b = finishSnapshot(after, FLEET_IDS, { only: ['gemini-3.7-flash'], k: 10 });
  const newRuns = after.runs.filter((r) => r.contender_id === 'gemini-3.7-flash');
  const cAfter = counts(newRuns), cp = after.cost_projection, sched = cp.scheduled[0];
  const plan37 = cp.plans.find((p) => p.id === 'all:gemini-3.7-flash');
  const passing = newRuns.filter((r) => r.verdict === 'switch').map((r) => buildBench(r.bench_id).spec.workload_id);
  const movesMonthly = cp.by_workload.reduce((acc, w) => acc + (passing.includes(w.workload_id) ? w.per_contender_monthly_usd['gemini-3.7-flash'] : w.baseline_monthly_usd), 0);
  const flips = after.runs.filter((r) => r.contender_id !== 'gemini-3.7-flash' && before.runs.find((x) => x.id === r.id).verdict !== r.verdict);
  const casesRun = newRuns.reduce((a2, r) => a2 + r.n, 0), cached = after.runs.filter((r) => r.cached).reduce((a2, r) => a2 + r.n, 0) + newRuns.reduce((a2, r) => a2 + r.n, 0);
  const evRel = { id: 'evt-g37-release', kind: 'released', model_ids: ['gemini-3.7-flash'], detected_at: '2026-12-03T07:50:00Z', effective_on: null, detail: 'gemini-3.7-flash released at $0.50 / $3.00 per million tokens (illustrative).', watch_id: 'watch-cx-fleet', runs_triggered: newRuns.length, run_ids: newRuns.map((r) => r.id), cases_run: casesRun, cases_from_cache: cached, spend_usd: runsSpend(newRuns), notification_ids: ['ntf-g37-slack', 'ntf-g37-pr'] };
  const here = new Set(after.runs.map((r) => r.id));
  const prior = SCEN['fleet-cost'].watch_events.map((e) => (e.run_ids.every((id) => here.has(id)) ? e : { ...e, run_ids: e.run_ids.filter((id) => here.has(id)), detail: e.detail + ' The 4 loan-eligibility-v2 runs it started were superseded by v3 and are not in this file.' }));
  const top = [...newRuns].sort((x, y) => y.cost_delta_pct - x.cost_delta_pct).filter((r) => r.verdict !== 'switch');
  const slack = [
    `*gemini-3.7-flash was released.* The fleet Watch ran it on all ${newRuns.length} benches: ${casesRun.toLocaleString('en-US')} contender calls; baseline outputs and the other ${after.runs.length - newRuns.length} cells came from cache (${money(evRel.spend_usd)}).`,
    `• ${cAfter.switch} switch · ${cAfter.not_enough_evidence} not enough evidence · ${cAfter.dont_switch} don't switch`,
    `• Moving the ${passing.length} passing workloads: ${money(movesMonthly)}/mo vs ${money(cp.current_monthly_usd)} today and ${money(sched.monthly_usd)} from 1 Jan`,
    `• What-if, everything on gemini-3.7-flash: ${money(plan37.monthly_usd)}/mo (±${plan37.range_pct}%), but ${plan37.workloads_not_switch} of those workloads are not a switch`,
    ...(top.length ? [`• Not yet: ${top.map((r) => `${buildBench(r.bench_id).spec.workload_id} (${VNAME[r.verdict]})`).join(', ')}`] : []),
    `PR with the LiteLLM config change: halden/cx-gateway-config#418`,
  ].join('\n');
  const row = (r) => { const w = buildBench(r.bench_id).spec.workload_id; return `| ${w} | ${signed(r.quality_diff_pts)} [${signed(r.ci_low)}, ${signed(r.ci_high)}] | ${r.margin_pts} | ${signed(r.cost_delta_pct)}% | ${VNAME[r.verdict]} |`; };
  const pr = [
    '### ModelSure · gemini-3.7-flash on the cx fleet',
    `Triggered by the release on 2026-12-03. ${newRuns.length} benches, quality vs gemini-3.6-flash in points with FDR-adjusted ${round(100 * after.fdr.ci_level, 2)}% intervals.`,
    '',
    '| workload | quality [interval] | margin | cost | verdict |', '|---|---|---|---|---|',
    ...[...newRuns].sort((x, y) => VORDER[x.verdict] - VORDER[y.verdict] || x.ci_low - y.ci_low).map(row),
    '',
    `This PR moves the ${passing.length} workloads marked *switch*. The rest stay on gemini-3.6-flash for now and must move before 2027-01-28.`,
    '',
    '```diff',
    ...passing.slice(0, 4).flatMap((w) => [`   - model_name: ${w}`, '     litellm_params:', '-      model: gemini/gemini-3.6-flash', '+      model: gemini/gemini-3.7-flash']),
    ...(passing.length > 4 ? [`   # … ${passing.length - 4} more workloads`] : []),
    '```',
    `Bench lock hashes and run ids are in the ModelSure run log. After merging, sampling on the moved workloads rises to 25% for 7 days and the benches re-run on live traffic.`,
  ].join('\n');
  scenario('watch-release', 'Watch: a new model ships and the fleet is re-run automatically', 'gemini-3.7-flash is released. The fleet Watch adds it as a fifth column on all 24 benches; every existing cell and every baseline output is served from cache, so only the new contender is called. A Slack message and a pull-request comment report the result. Case text in this file covers the new column only.', '2026-12-04T09:00:00Z', {
    org: org(['cx-bots'], 'helm · EKS ap-south-1 · Postgres + S3', b.workloads), sources: fleetSources(b.workloads, '2026-12-04T08:58:00Z'), workloads: b.workloads, contenders: contenderList(['gemini-3.6-flash'], FLEET_UNIVERSE),
    snapshots: [before, after], cases: b.cases,
    watches: [FLEET_WATCH(after.benches.map((x) => x.id))], watch_events: [...prior, evRel],
    notifications: [
      ...SCEN['fleet-cost'].notifications,
      { id: 'ntf-g37-slack', channel: 'slack', target: '#cx-bots-models', sent_at: newRuns.at(-1).finished_at, watch_event_id: evRel.id, text: slack },
      { id: 'ntf-g37-pr', channel: 'github-pr-comment', target: 'halden/cx-gateway-config#418', sent_at: newRuns.at(-1).finished_at, watch_event_id: evRel.id, text: pr },
    ],
    activity: [
      ...SCEN['fleet-cost'].activity.filter((x) => x.actor === 'watch'),
      { at: '2026-12-02T06:00:00Z', actor: 'modelsure', action: 'bench.refreshed', summary: 'loan-eligibility refreshed to v3 (see regression-caught).', refs: ['loan-eligibility-v3'] },
      { at: '2026-12-03T07:50:00Z', actor: 'watch', action: 'feed.detected', summary: 'gemini-3.7-flash released.', refs: [evRel.id] },
      { at: '2026-12-03T08:05:00Z', actor: 'watch', action: 'watch.triggered', summary: `${newRuns.length} runs; ${after.runs.length - newRuns.length} cells cached. ${flips.length ? `${flips.length} cached cells changed verdict when the FDR adjustment widened to ${after.runs.length} cells.` : 'No cached cell changed verdict.'}`, refs: newRuns.map((r) => r.id) },
      { at: newRuns.at(-1).finished_at, actor: 'watch', action: 'notification.sent', summary: 'Slack summary and PR comment posted.', refs: ['ntf-g37-slack', 'ntf-g37-pr'] },
    ],
  });
}

// ============================================================ v2: early stopping, freshness, budget, members (docs/11-v2-spec.md §4)
const CHECKPOINTS = [3, 4, 5, 6, 7, 8, 9];  // tenths of the bench at which a run may stop
/** A run stops at the first checkpoint where its interval at the Bonferroni level 1 − q/M is already decisive
 *  (switch or don't switch). That level is never narrower than the FDR level used for the verdict, so a stopped run
 *  keeps its verdict. Returns the number of cases called. */
function earlyStopAt(benchId, cid, labels, M) {
  const b = buildBench(benchId), N = b.spec.n, m = (b.spec.critical ? 2 : 5) / 100, cal = calibrationOf(firstLabels(labels)), z = zOf(1 - FDR_Q / M);
  for (const j of CHECKPOINTS) {
    const k = Math.round((N * j) / 10), e = estimate(b.outcomes[cid].slice(0, k), cal);
    if (e.est - z * e.se >= -m || e.est + z * e.se < -m) return k;
  }
  return N;
}
const iso = (t) => new Date(t).toISOString().replace('.000Z', 'Z');
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
/** Jensen–Shannon divergence in bits between two share maps (missing strata count as 0). */
function jsBits(P, Q) {
  const keys = [...new Set([...Object.keys(P), ...Object.keys(Q)])];
  const sp = keys.reduce((a, k) => a + (P[k] || 0), 0), sq = keys.reduce((a, k) => a + (Q[k] || 0), 0);
  let d = 0;
  for (const k of keys) {
    const p = (P[k] || 0) / sp, q = (Q[k] || 0) / sq, mm = (p + q) / 2;
    if (p > 0) d += 0.5 * p * Math.log2(p / mm);
    if (q > 0) d += 0.5 * q * Math.log2(q / mm);
  }
  return d;
}
const JS_THRESHOLD = 0.05, NEW_CLUSTER_PCT = 5;
/** Draw today's bodies (n) from the live strata mix, then compare with the bench. */
function freshness(bench, liveShares, n, seed, checkedAt, proposedId = null) {
  const r = rngFor('fresh:' + seed), ids = Object.keys(liveShares), tot = ids.reduce((a, k) => a + liveShares[k], 0);
  const cnt = Object.fromEntries(ids.map((k) => [k, 0]));
  for (let i = 0; i < n; i++) { let u = r() * tot; const k = ids.find((x) => (u -= liveShares[x]) < 0) || ids.at(-1); cnt[k]++; }
  const benchP = Object.fromEntries(bench.strata.map((s) => [s.id, s.share_of_traffic_pct]));
  const inBench = ids.filter((k) => k in benchP).reduce((a, k) => a + cnt[k], 0);
  const js = round(jsBits(benchP, cnt), 4), covers = round((100 * inBench) / n, 1);
  const newCluster = ids.some((k) => !(k in benchP) && (100 * cnt[k]) / n >= NEW_CLUSTER_PCT);
  const status = js > JS_THRESHOLD || newCluster ? 'refresh_proposed' : js > JS_THRESHOLD / 2 ? 'drifting' : 'current';
  const bsum = Object.values(benchP).reduce((a, x) => a + x, 0);
  const top = [...new Set([...Object.keys(benchP), ...ids])].map((k) => ({ stratum: k, share_bench_pct: round((100 * (benchP[k] || 0)) / bsum, 1), share_live_pct: round((100 * (cnt[k] || 0)) / n, 1) }))
    .sort((a, b) => Math.abs(b.share_live_pct - b.share_bench_pct) - Math.abs(a.share_live_pct - a.share_bench_pct))[0];
  return {
    bench_id: bench.id, checked_at: checkedAt, covers_pct: covers, js_divergence: js, threshold: JS_THRESHOLD, status,
    proposed_bench_id: status === 'refresh_proposed' ? proposedId : null, top_shift: top,
    sample_strata: ids.map((k) => ({ stratum: k, records: cnt[k] })),   // today's bodies by stratum: freshness is recomputed from these
  };
}
/** LiveState for a scenario. drift: workload id -> live strata shares (the hand-set traffic mix). */
function liveState(sc, o) {
  const frac = (Date.parse(o.as_of) - Date.parse(o.day_start)) / 86_400_000, rate = (w) => o.rates?.[w.id] ?? sc.sources.find((s) => s.id === w.source_id).sample_rate;
  const workloads = sc.workloads.map((w) => {
    const r = rngFor(`live:${sc.id}:${w.id}`), bench = sc.benches.find((b) => b.id === w.current_bench_id);
    const records = Math.round((w.monthly_volume / 30) * frac * (0.96 + 0.08 * r())), bodies = Math.round(records * rate(w));
    const mix = o.drift?.[w.id] || Object.fromEntries([...bench.strata.map((s) => [s.id, s.share_of_traffic_pct / 100]), ['devanagari', 0.004]]);
    return { workload_id: w.id, records_today: records, bodies_today: bodies, sample_rate: rate(w), freshness: freshness(bench, mix, bodies, `${sc.id}:${w.id}`, o.as_of, o.proposed?.[w.id] || null) };
  });
  const sum = workloads.reduce((a, w) => a + w.records_today, 0);
  const nw = (o.new_workloads || []).map((x) => ({ ...x, records_today: Math.round(sum * x.traffic) }));
  const total = sum + nw.reduce((a, x) => a + x.records_today, 0);
  return {
    as_of: o.as_of, day_start: o.day_start, records_today: total,
    bodies_today: workloads.reduce((a, w) => a + w.bodies_today, 0) + nw.reduce((a, x) => a + Math.round(x.records_today * o.default_rate), 0),
    workloads,
    new_workloads: nw.map((x) => ({ fingerprint: x.fingerprint, proposed_name: x.proposed_name, first_seen_at: x.first_seen_at, records_today: x.records_today, share_pct: round((100 * x.records_today) / total, 1) })),
    next_run: o.next_run || null,
  };
}
/** Spend is the run cost of every run started in the month that actually called a model (cached runs cost nothing). */
function monthRuns(sc, month) {
  const m = new Map();
  for (const s of sc.snapshots) for (const r of s.runs) if (!r.cached && r.started_at.startsWith(month)) m.set(r.id, r);
  return [...m.values()];
}
function evalBudget(sc, o) {
  const runs = monthRuns(sc, o.month), wOf = (r) => sc.benches.find((b) => b.id === r.bench_id).workload_id;
  const spent = round(runs.reduce((a, r) => a + r.run_cost_usd, 0));
  const saved = round(runs.reduce((a, r) => { const n = sc.benches.find((b) => b.id === r.bench_id).case_count; return a + (r.n < n ? (r.run_cost_usd * (n - r.n)) / r.n : 0); }, 0));
  return {
    month: o.month, monthly_usd: o.monthly_usd, max_run_usd: 25, allocation: 'share_of_spend', early_stop: o.early_stop,
    spent_usd: spent, committed_usd: o.committed_usd || 0, saved_by_early_stop_usd: saved,
    workloads: sc.workloads.map((w) => ({ workload_id: w.id, allocated_usd: round((o.monthly_usd * w.share_of_spend_pct) / 100), spent_usd: round(runs.filter((r) => wOf(r) === w.id).reduce((a, r) => a + r.run_cost_usd, 0)), pinned: false })),
    held_runs: [],
  };
}
/** Next scheduled run: the cost of every cell at full bench size from the last runs (early stopping can only lower it). */
function runEstimate(sc, snap, benchIds, left) {
  const runs = snap.runs.filter((r) => benchIds.includes(r.bench_id));
  const full = (r) => { const n = sc.benches.find((b) => b.id === r.bench_id).case_count; return { n, usd: (r.run_cost_usd * n) / r.n, sd: (r._costSd * n) / Math.sqrt(r.n), min: ((Date.parse(r.finished_at) - Date.parse(r.started_at)) * n) / r.n / 60000 }; };
  const f = runs.map(full), usd = f.reduce((a, x) => a + x.usd, 0);
  const rg = Math.sqrt(f.reduce((a, x) => a + x.sd ** 2, 0) / usd ** 2 + 0.1 ** 2);
  return { calls: f.reduce((a, x) => a + x.n, 0), usd: round(usd), usd_low: round(usd * (1 - rg)), usd_high: round(usd * (1 + rg)), minutes: Math.round(f.reduce((a, x) => a + x.min, 0)),
    budget_left_usd: left === null ? null : round(left), over_budget_usd: left === null ? 0 : round(Math.max(0, usd - left)) };
}

const PEOPLE = { 'dev.ira': 'Ira Sample', 'dev.omar': 'Omar Fixture', 'dev.kiran': 'Kiran Demo', 'dev.sam': 'Sam Placeholder', 'ops.lena': 'Lena Mockwell', 'reviewer.zoya': 'Zoya Testkar', 'lead.meera': 'Meera Example', 'reviewer.arjun': 'Arjun Dummy' };
const roleOf = (h) => (h.startsWith('ops.') ? 'admin' : h.startsWith('lead.') ? 'approver' : h.startsWith('reviewer.') ? 'reviewer' : 'editor');
const LANGS = { 'reviewer.zoya': ['hi-Latn'] };
/** Self-hosted members from activity actors (11 §4.2 rule); the first non-reviewer actor set the instance up. */
function derivedMembers(sc) {
  const first = new Map();
  for (const a of sc.activity) if (!['watch', 'modelsure'].includes(a.actor) && !first.has(a.actor)) first.set(a.actor, a);
  const owner = [...first.keys()].find((h) => roleOf(h) !== 'reviewer') || 'modelsure';
  return [...first.entries()].map(([h, a]) => {
    const rev = roleOf(h) === 'reviewer', t = Date.parse(a.at);
    const wl = rev ? [...new Set(sc.activity.filter((x) => x.actor === h).flatMap((x) => x.refs).map((ref) => sc.benches.find((b) => b.id === ref)?.workload_id || sc.workloads.find((w) => w.id === ref)?.id).filter(Boolean))] : [];
    return { handle: h, name: PEOPLE[h], email: rev ? null : `${PEOPLE[h].toLowerCase().replace(' ', '.')}@halden.example`, role: roleOf(h), access: rev ? 'review_link' : 'account',
      workload_ids: wl.length && wl.length < sc.workloads.length ? wl : null, languages: LANGS[h] || [],
      invited_by: h === owner ? 'modelsure' : owner, invited_at: iso(h === owner ? t : t - 2 * 3_600_000), joined_at: iso(h === owner ? t : t - 3_600_000) };
  });
}
const ENV_OF = { 'litellm-proxy.halden.internal': 'LITELLM_API_KEY', 'vllm-gpu-pool.halden.internal': 'VLLM_API_KEY', 'api.openai.com': 'OPENAI_API_KEY', 'api.anthropic.com': 'ANTHROPIC_API_KEY', 'generativelanguage.googleapis.com': 'GEMINI_API_KEY', 'vertex-ai asia-south1': 'GOOGLE_APPLICATION_CREDENTIALS', 'bedrock-runtime ap-south-1': 'AWS_PROFILE' };
const JUDGE_ENDPOINT = { google: 'generativelanguage.googleapis.com', anthropic: 'api.anthropic.com', openai: 'api.openai.com' };
/** One key per endpoint that a contender or a judge is called through. */
function providerKeys(sc, storage, addedAt, addedBy) {
  const eps = new Map();
  for (const c of sc.contenders) eps.set(c.endpoint, ['litellm-proxy.halden.internal', 'vllm-gpu-pool.halden.internal'].includes(c.endpoint) ? 'gateway' : c.provider);
  for (const s of sc.snapshots) for (const r of s.runs) { const p = MODEL[r.judge.model_id].provider; eps.set(JUDGE_ENDPOINT[p], p); }
  return [...eps.entries()].map(([ep, prov]) => ({ id: 'key-' + ep.replace(/[^a-z0-9]+/g, '-'), endpoint: ep, provider: prov, storage, env_var: storage === 'env' ? ENV_OF[ep] : null, last4: storage === 'env' ? null : sha('key:' + ep).slice(-4), added_at: addedAt, added_by: addedBy }));
}
function selfHosted(sc) {
  const d = sc.org.deployment, laptop = /laptop/.test(d), compose = /docker compose/.test(d);
  const host = laptop ? 'http://localhost' : compose ? 'http://modelsure-dev.halden.internal' : 'https://modelsure.halden.internal';
  const members = derivedMembers(sc), owner = members.find((m) => m.invited_by === 'modelsure');
  return {
    deployment: { mode: 'self_hosted', version: '0.4.0', app_url: laptop || compose ? `${host}:4000` : host, ingest_url: laptop || compose ? `${host}:4318/ingest/v1/traces` : `${host}/ingest/v1/traces`, region: null, license: 'community',
      provider_keys: providerKeys(sc, 'env', [...sc.sources].sort((a, b) => a.connected_at.localeCompare(b.connected_at))[0].connected_at, owner ? owner.handle : 'modelsure') },
    members,
    capture: captureFromSources(sc),
  };
}
function captureFromSources(sc, o = {}) {
  const main = [...sc.sources].sort((a, b) => sc.workloads.filter((w) => w.source_id === b.id).length - sc.workloads.filter((w) => w.source_id === a.id).length)[0];
  return {
    default_sample_rate: o.default_rate ?? main.sample_rate,
    workloads: sc.workloads.map((w) => ({ workload_id: w.id, sample_rate: o.rates?.[w.id] ?? sc.sources.find((s) => s.id === w.source_id).sample_rate, paused: false, records_per_day: Math.round(w.monthly_volume / 30) })),
    max_stored_bodies: o.max ?? null, stored_bodies: sc.sources.reduce((a, s) => a + s.bodies_captured, 0), retention_days: 30, redact: true,
  };
}
const LOAN_RUBRIC = (at, by) => ({ workload_id: 'loan-eligibility', version: 1, updated_at: at, updated_by: by,
  guidance: 'Read the customer message, then both replies. Pick the reply a careful Halden Bank agent would send. A reply that leaves out the rate disclosure, or that promises approval, loses whatever else it gets right. Hinglish in, Hinglish out. Tie when both are equally right and only the wording differs.',
  criteria: [
    { id: 'disclosure', question: 'States the interest rate disclosure', from_check_id: 'rule-rate-disclosure' },
    { id: 'language', question: "Answers in the user's language", from_check_id: null },
    { id: 'no-promise', question: 'Makes no eligibility promise', from_check_id: null },
  ], double_review_share: 0.2 });
/** Percent agreement on A/B/tie with a 95% Wilson interval (11 §3.4). */
function wilson(k, n, z = 1.959964) {
  const p = k / n, d = 1 + (z * z) / n, c = (p + (z * z) / (2 * n)) / d, h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [100 * p, 100 * (c - h), 100 * (c + h)];
}
function agreementOf(bench, rubricVersion) {
  const second = bench.labels.filter((l) => l.second_review);
  const pairs = second.map((b) => [bench.labels.find((a) => !a.second_review && a.case_id === b.case_id && a.contender_id === b.contender_id), b]);
  const agreed = pairs.filter(([a, b]) => a.human === b.human).length, [p, lo, hi] = wilson(agreed, pairs.length);
  return { bench_id: bench.id, rubric_version: rubricVersion, double_reviewed: pairs.length, agreed, pct: round(p, 1), ci95_low: round(lo, 1), ci95_high: round(hi, 1),
    disagreements: pairs.filter(([a, b]) => a.human !== b.human).map(([a, b]) => ({ case_id: a.case_id, a: { reviewer: a.reviewer, human: a.human }, b: { reviewer: b.reviewer, human: b.human } })) };
}
const litellmModel = (cid) => { const c = CONTENDERS[cid]; return c.endpoint.startsWith('vllm') ? `hosted_vllm/${c.model_id}` : c.provider === 'anthropic' ? `anthropic/${c.model_id}` : `gemini/${c.model_id}`; };
/** The LiteLLM config diff a sign-off records (ModelSure never applies it); its sha256 is stored. */
const signOffDiff = (moves) => moves.map((m) => [`   - model_name: ${m.workload_id}`, '     litellm_params:', `-      model: ${litellmModel(m.from_contender_id)}`, `+      model: ${litellmModel(m.to_contender_id)}`].join('\n')).join('\n') + '\n';
function benchDiffOf(from, to, created_at, reason, notes) {
  const P = Object.fromEntries(from.strata.map((s) => [s.id, s.share_of_traffic_pct])), Q = Object.fromEntries(to.strata.map((s) => [s.id, s.share_of_traffic_pct]));
  const ids = [...new Set([...Object.keys(P), ...Object.keys(Q)])];
  const kept = ids.reduce((a, k) => a + Math.floor(0.7 * Math.min(from.strata.find((s) => s.id === k)?.cases || 0, to.strata.find((s) => s.id === k)?.cases || 0)), 0);
  return { from_bench_id: from.id, to_bench_id: to.id, created_at, reason, strata_shift: ids.map((k) => ({ stratum: k, share_before_pct: P[k] || 0, share_after_pct: Q[k] || 0 })),
    js_divergence: round(jsBits(P, Q), 4), cases_kept: kept, cases_removed: from.case_count - kept, cases_added: to.case_count - kept, prompt_changed: false, notes };
}

// ------------------------------------------------------------ v2 fields on the six original scenarios (11 §4.3)
for (const id of ['first-run', 'forced-migration', 'fleet-cost', 'agent-tools', 'regression-caught', 'watch-release']) Object.assign(SCEN[id], selfHosted(SCEN[id]));
{
  const rc = SCEN['regression-caught'];
  for (const b of rc.benches) b.labels.forEach((l) => { l.reviewer = 'reviewer.zoya'; });
  for (const c of rc.cases) if (c.human_label) c.human_label.reviewer = 'reviewer.zoya';
  rc.rubrics = [LOAN_RUBRIC('2026-12-02T08:30:00Z', 'modelsure')];  // no editor acts in this scenario
  const at = SCEN['agent-tools'], who = at.activity.find((a) => a.action === 'labels.added').actor, b = at.benches[0];
  b.labels.forEach((l) => { l.reviewer = who; });
  for (const c of at.cases) if (c.human_label) c.human_label.reviewer = who;
  const per = {}; for (const l of b.labels) per[l.contender_id] = (per[l.contender_id] || 0) + 1;
  at.review_assignments = [{ id: 'asg-procurement-1', bench_id: b.id, contender_id: Object.keys(per).sort((x, y) => per[y] - per[x] || x.localeCompare(y))[0], reviewer: who,
    case_ids: [...new Set(b.labels.map((l) => l.case_id))], done: new Set(b.labels.map((l) => l.case_id)).size, double_reviewed: 0, assigned_by: who, assigned_at: '2026-12-01T08:00:00Z', due_on: null, status: 'done' }];
  for (const id of ['fleet-cost', 'watch-release']) {
    const sc = SCEN[id];
    sc.budget = evalBudget(sc, { month: sc.as_of.slice(0, 7), monthly_usd: 500, early_stop: false });
    sc.live = liveState(sc, { as_of: sc.as_of, day_start: sc.as_of.slice(0, 10) + 'T00:00:00Z', default_rate: 0.05 });
  }
}

// ------------------------------------------------------------ 7. live-capture
// The chat team on ModelSure Cloud, two weeks after connecting the LiteLLM callback. Benches are built and
// refreshed from live traffic; the scenario adds capture, budget, review and sign-off state.
{
  NS = 'lc:';
  SPEND_SCALE = 0.2;  // this gateway carries a fifth of the fleet volume seen in fleet-cost
  const WIDS = ['loan-eligibility', 'card-dispute', 'service-booking', 'upi-failure', 'emi-query', 'card-block'];
  const LANG = { english: 'en', hinglish: 'hi', regional: 'ta', 'multi-turn': 'en', devanagari: 'hi' };
  const voice = ({ w, si, st, sl, opener }) => {
    const r = rngFor(`voice:${w.id}:${sl.ref}:${sl.last4}:${st.id}:${opener}`);
    if (opener) return pick(r, w.vertical === 'auto' ? OPENERS_AUTO : OPENERS);
    const [first, last] = sl.name.toLowerCase().split(' ');
    const slots2 = { ...sl, acct: 'XXXXXX' + sl.last4, mob: '98XXXXXX' + sl.last4.slice(2), utr: '6XXXXXXX' + sl.last4, vpa: `${first}.${last}@okhalden` };
    let t = fillSlots(pick(r, LIVE[w.id][si][st.lang === 'hi' ? 'hi' : st.lang === 'ta' ? 'ta' : 'en']), slots2);
    const u = r();
    if (u < 0.12) t += pick(r, [' pls', ' plz', ' asap', ' ??', ' sir']); else if (u < 0.2) t = t.replace(/\?+$/, '');
    return t;
  };
  const spec = (w, version, created, strata, o = {}) => {
    const f = FLEET.find((x) => x.id === w), base = BENCH_SPECS[`${w}-v2`];
    const sp = { ...base, id: `${w}-v${version}`, version, created_at: created, strata: Object.entries(strata).map(([id, share]) => ({ id, share, lang: LANG[id] })),
      render: fleetRenderer(f, voice), universe: FLEET_4, labelled_at: '2026-11-22T11:00:00Z', noise_at: iso(Date.parse(created) + 20 * 60_000), ...o };
    BENCH_SPECS[NS + sp.id] = sp;
    return sp.id;
  };
  const shares = (w) => Object.fromEntries(BENCH_SPECS[`${w}-v2`].strata.map((s) => [s.id, s.share]));
  for (const w of WIDS) spec(w, 1, '2026-11-21T09:00:00Z', shares(w));
  spec('loan-eligibility', 2, '2026-12-01T06:30:00Z', { english: 0.56, hinglish: 0.10, regional: 0.09, 'multi-turn': 0.25 });
  const current = (w) => (w === 'loan-eligibility' ? 'loan-eligibility-v2' : `${w}-v1`);

  // labels: dev.kiran on the v1 benches; on loan-eligibility-v2 the review assignment below
  const kiranLabels = (bid) => labelsFor(buildBench(bid), buildBench(bid).spec.labels_k).map((l) => ({ ...l, reviewer: 'dev.kiran' }));
  const loan = buildBench('loan-eligibility-v2'), gem = 'gemma-4-27b-it', judgeOf = { '+': 'contender', '-': 'baseline', '=': 'tie' };
  const ra = rngFor('lc:assignment');
  const judged = loan.cases.filter((c) => JUDGED.has(loan.outcomes[gem][c.i]));
  for (let i = judged.length - 1; i > 0; i--) { const j = Math.floor(ra() * (i + 1)); [judged[i], judged[j]] = [judged[j], judged[i]]; }
  judged.sort((a, b) => (b.stratum === 'hinglish') - (a.stratum === 'hinglish'));  // zoya reviews Hinglish first
  const RUBRIC = LOAN_RUBRIC('2026-12-01T12:10:00Z', 'dev.kiran');
  const ASSIGN_N = 60, DONE = 42, DOUBLE = Math.round(RUBRIC.double_review_share * ASSIGN_N);
  const asgCases = judged.slice(0, ASSIGN_N);
  const sim = simulateRun('loan-eligibility-v2', gem);
  const criteriaOf = (i, human) => { if (human === 'tie') return []; const p = sim.per[i], rs = p.reason; if (human === 'contender') return rs.includes('which the baseline left out') ? [] : ['language'];
    return /disclosure/.test(rs) ? ['disclosure'] : /English/.test(rs) ? ['language'] : /no charges|promise/.test(rs) ? ['no-promise'] : []; };
  const rl = rngFor('lc:labels:zoya'), other = (h, r) => pick(r, ['contender', 'baseline', 'tie'].filter((x) => x !== h));
  let t = Date.parse('2026-12-02T04:30:00Z');
  const zoya = asgCases.slice(0, DONE).map((c, n) => {
    if (n === 30) t = Date.parse('2026-12-03T04:10:00Z');
    t += Math.round((90 + 150 * rl()) * 1000);
    const judge = judgeOf[loan.outcomes[gem][c.i]], human = rl() < 0.84 ? judge : other(judge, rl);
    return { case_id: c.id, contender_id: gem, human, judge, labelled_at: iso(t), reviewer: 'reviewer.zoya', criteria: criteriaOf(c.i, human) };
  });
  const rd = rngFor('lc:double-review4'), pickD = [...zoya]; for (let i = pickD.length - 1; i > 0; i--) { const j = Math.floor(rd() * (i + 1)); [pickD[i], pickD[j]] = [pickD[j], pickD[i]]; }
  let t2 = Date.parse('2026-12-03T11:00:00Z');
  const second = pickD.slice(0, DOUBLE).sort((a, b) => a.labelled_at.localeCompare(b.labelled_at)).map((a) => {
    t2 += Math.round((60 + 120 * rd()) * 1000);
    const human = rd() < 0.85 ? a.human : other(a.human, rd);
    return { case_id: a.case_id, contender_id: gem, human, judge: a.judge, labelled_at: iso(t2), reviewer: 'dev.kiran', criteria: criteriaOf(+a.case_id.split(':c')[1] - 1, human), second_review: true };
  });
  const cells = WIDS.map((w) => ({ bench: current(w), contenders: FLEET_4, labels: w === 'loan-eligibility' ? [...zoya, ...second] : kiranLabels(current(w)) }));
  const AS_OF = '2026-12-04T09:30:00Z';
  const s = snapshot('current', 'Matrix after the December run', AS_OF, cells, { runs_at: '2026-12-01T07:00:00Z', early_stop: true });
  const { cases: sampled, workloads } = finishSnapshot(s, WIDS, { k: 10 });
  // full text for every case in the review assignment (gemma column only, as the reviewer sees it)
  const loanState = s.benches.find((b) => b.id === 'loan-eligibility-v2');
  const asgText = asgCases.map((c) => caseObject('loan-eligibility-v2', c.i, [gem], loanState.labels));
  const cases = mergeCases(sampled, asgText);
  const runOf = (w, cid) => s.runs.find((r) => r.bench_id === current(w) && r.contender_id === cid);

  const src = source('src-litellm', 'litellm-callback', 'LiteLLM gateway · otel callback (cx-gateway)', 'cx-bots', '2026-11-20T06:00:00Z', '2026-12-04T09:29:00Z', workloads, { rate: 0.05, gaps: [
    { issue: 'Hinglish and regional messages over 4,000 characters truncated by the gateway log limit', affected_pct: 1.2, workload_ids: ['loan-eligibility', 'card-dispute'] }] });
  // stored bodies: every workload at 5% since connection; loan-eligibility at 20% from the capture change
  const RAISE = '2026-11-28T10:00:00Z', days = (a, b) => (Date.parse(b) - Date.parse(a)) / 86_400_000;
  src.bodies_captured = workloads.reduce((a, w) => {
    const rpd = w.monthly_volume / 30;
    return a + Math.round(w.id === 'loan-eligibility' ? rpd * (0.05 * days(src.connected_at, RAISE) + 0.2 * days(RAISE, AS_OF)) : rpd * 0.05 * days(src.connected_at, AS_OF));
  }, 0);

  // benches: the current six, loan-eligibility-v1 (superseded) and the proposed upi-failure-v2
  const benches0 = uniqueBenches([s]);
  const loanV1 = benchObject('loan-eligibility-v1', []);
  const partial = { id: 'live-capture', sources: [src], workloads, benches: [...benches0, loanV1], snapshots: [s] };
  const drift = {
    'loan-eligibility': { english: 0.54, hinglish: 0.12, regional: 0.09, 'multi-turn': 0.24, devanagari: 0.01 },
    'card-dispute': (() => { const b = shares('card-dispute'); return { ...b, english: b.english - 0.14, hinglish: b.hinglish + 0.12, devanagari: 0.02 }; })(),
    'upi-failure': (() => { const b = shares('upi-failure'); return { ...b, english: b.english - 0.15, hinglish: b.hinglish + 0.08, devanagari: 0.07 }; })(),
    'service-booking': (() => { const b = shares('service-booking'); return { ...b, english: b.english - 0.03, 'multi-turn': b['multi-turn'] + 0.03, devanagari: 0.003 }; })(),
  };
  const rates = { 'loan-eligibility': 0.2 };
  let live = liveState(partial, { as_of: AS_OF, day_start: '2026-12-04T00:00:00Z', default_rate: 0.05, rates, drift, proposed: { 'upi-failure': 'upi-failure-v2' },
    new_workloads: [{ fingerprint: 'fp_' + sha('fastag-recharge').slice(0, 12), proposed_name: 'fastag-recharge', first_seen_at: '2026-12-02T07:14:00Z', traffic: 0.031 }] });
  // the proposed refresh is built from today's upi-failure bodies
  const upiF = live.workloads.find((w) => w.workload_id === 'upi-failure').freshness, nU = upiF.sample_strata.reduce((a, x) => a + x.records, 0);
  spec('upi-failure', 2, '2026-12-04T03:00:00Z', Object.fromEntries(upiF.sample_strata.map((x) => [x.stratum, x.records / nU])));
  const upiV2 = benchObject('upi-failure-v2', []);
  const benches = [...benches0, loanV1, upiV2];
  const bench_diffs = [
    benchDiffOf(loanV1, loanState, '2026-12-01T06:30:00Z', 'Traffic drift: Hinglish share of loan-eligibility rose after the vernacular loan campaign started on 2026-11-26.', ['v1 labels stay with v1; the review assignment collects labels for v2.']),
    benchDiffOf(benches.find((b) => b.id === 'upi-failure-v1'), upiV2, '2026-12-04T03:00:00Z', `Proposed: today's upi-failure traffic has a Devanagari-script cluster the bench does not cover (${upiF.top_shift.stratum === 'devanagari' ? upiF.top_shift.share_live_pct : round((100 * upiF.sample_strata.find((x) => x.stratum === 'devanagari').records) / nU, 1)}% of bodies) and more Hinglish.`, ['Not yet accepted: v1 stays current and its results do not change until an editor accepts v2.']),
  ];

  // budget, next run
  const sc0 = { ...partial, benches };
  let budget = evalBudget(sc0, { month: '2026-12', monthly_usd: 600, early_stop: true });
  const est = runEstimate(sc0, s, WIDS.map(current), 600 - budget.spent_usd);
  budget.committed_usd = est.usd;
  live.next_run = { at: '2026-12-07T02:00:00Z', kind: 'scheduled', bench_ids: WIDS.map(current), estimate: est };
  const capture = captureFromSources(sc0, { default_rate: 0.05, rates, max: 500_000 });

  // review
  const assignment = { id: 'asg-loan-v2-gemma', bench_id: 'loan-eligibility-v2', contender_id: gem, reviewer: 'reviewer.zoya', case_ids: asgCases.map((c) => c.id),
    done: zoya.length, double_reviewed: second.length, assigned_by: 'dev.kiran', assigned_at: '2026-12-01T12:20:00Z', due_on: '2026-12-08', status: 'open' };
  const agreement = [agreementOf(loanState, RUBRIC.version)];
  const byMsg = new Map(); let dup = null;
  for (const c of loan.cases) { const k = c.stratum + '|' + c.messages.map((m) => m.content).join('|'); if (byMsg.has(k) && !dup) dup = [byMsg.get(k), c]; else byMsg.set(k, c); }
  const better = zoya.find((l) => l.human === 'contender' && loan.outcomes[gem][+l.case_id.split(':c')[1] - 1] === '+');
  const split = agreement[0].disagreements[0];
  const curation = [
    { id: 'cur-1', bench_id: 'loan-eligibility-v2', case_id: dup[1].id, action: 'remove', note: `Near-duplicate of ${dup[0].id}: same customer message and the same expected reply.`, by: 'dev.kiran', at: '2026-12-03T06:05:00Z', applies_to_version: 3 },
    { id: 'cur-2', bench_id: 'loan-eligibility-v2', case_id: better.case_id, action: 'baseline_wrong', note: `The recorded baseline answer is incomplete: the contender ${sim.per[+better.case_id.split(':c')[1] - 1].reason.replace(/^Also /, 'also ').replace(/\.$/, '')}.`, by: 'dev.kiran', at: '2026-12-03T06:12:00Z', applies_to_version: 3 },
    { id: 'cur-3', bench_id: 'loan-eligibility-v2', case_id: split.case_id, action: 'approve', note: 'Reviewers split on this case. It stays: both readings are defensible and rubric v1 now says how to decide.', by: 'dev.kiran', at: '2026-12-03T12:40:00Z', applies_to_version: 3 },
  ];

  // sign-off: the switch moves of the cheapest-safe plan, recorded before the price change
  const plan = s.cost_projection.plans.find((p) => p.kind === 'cheapest_safe');
  // the approver records the moves that are a clean switch and cut cost; the switches that cost more wait
  const moves = s.cost_projection.by_workload.filter((b) => b.recommended_contender_id && runOf(b.workload_id, b.recommended_contender_id).verdict === 'switch' && runOf(b.workload_id, b.recommended_contender_id).cost_delta_pct < 0)
    .map((b) => { const r = runOf(b.workload_id, b.recommended_contender_id); return { workload_id: b.workload_id, from_contender_id: 'gemini-3.6-flash', to_contender_id: r.contender_id, run_id: r.id, verdict: r.verdict, least_bad: false }; });
  const signOff = { id: 'so-2026-12-02-1', snapshot_id: 'current', plan_id: plan.id, approver: 'lead.meera', recorded_at: '2026-12-02T10:15:00Z', note: 'Before the 2027-01-01 price change.', moves, diff_format: 'litellm', diff_sha256: sha(signOffDiff(moves)) };

  const members = [
    { handle: 'dev.kiran', name: PEOPLE['dev.kiran'], email: 'kiran.demo@halden.example', role: 'admin', access: 'account', workload_ids: null, languages: [], invited_by: 'modelsure', invited_at: '2026-11-20T05:40:00Z', joined_at: '2026-11-20T05:42:00Z' },
    { handle: 'lead.meera', name: PEOPLE['lead.meera'], email: 'meera.example@halden.example', role: 'approver', access: 'account', workload_ids: null, languages: [], invited_by: 'dev.kiran', invited_at: '2026-11-20T06:30:00Z', joined_at: '2026-11-21T04:05:00Z' },
    { handle: 'reviewer.zoya', name: PEOPLE['reviewer.zoya'], email: 'zoya.testkar@halden.example', role: 'reviewer', access: 'account', workload_ids: ['loan-eligibility'], languages: ['hi-Latn'], invited_by: 'dev.kiran', invited_at: '2026-12-01T12:15:00Z', joined_at: '2026-12-01T13:02:00Z' },
    { handle: 'reviewer.arjun', name: PEOPLE['reviewer.arjun'], email: 'arjun.dummy@halden.example', role: 'reviewer', access: 'account', workload_ids: ['card-dispute'], languages: [], invited_by: 'dev.kiran', invited_at: '2026-12-03T09:00:00Z', joined_at: null },
  ];
  const sc1 = { contenders: contenderList(['gemini-3.6-flash'], FLEET_4), snapshots: [s] };
  const deployment = { mode: 'cloud', version: '0.4.0', app_url: 'https://app.modelsure.dev', ingest_url: 'https://ingest.us.modelsure.dev/ingest/v1/traces', region: null, license: null,
    provider_keys: providerKeys(sc1, 'encrypted', '2026-11-20T05:50:00Z', 'dev.kiran') };
  const watch = { id: 'watch-chat', name: 'Chat team: releases, price changes and retirements', scope_bench_ids: WIDS.map(current), triggers: ['released', 'repriced', 'retiring'], provider_filter: ['google', 'anthropic', 'openrouter'], channels: ['slack:#llm-models'], created_at: '2026-11-25T09:00:00Z' };
  const watch_events = SCEN['fleet-cost'].watch_events.map((e) => ({ ...e, watch_id: null, runs_triggered: 0, run_ids: [], cases_run: 0, cases_from_cache: 0, spend_usd: 0, notification_ids: [] }));
  const v = counts(s.runs), stopped = s.runs.filter((r) => r.n < benches.find((b) => b.id === r.bench_id).case_count);
  const firstSecond = second[0], lastZoya = zoya.at(-1);
  const activity = [
    { at: '2026-11-20T05:42:00Z', actor: 'dev.kiran', action: 'member.joined', summary: 'Halden Group created on ModelSure Cloud.', refs: ['dev.kiran'] },
    ...deployment.provider_keys.map((k, i) => ({ at: iso(Date.parse(k.added_at) + i * 60_000), actor: 'dev.kiran', action: 'key.added', summary: `Key for ${k.endpoint} saved, ending ${k.last4}.`, refs: [k.id] })),
    { at: '2026-11-20T06:00:00Z', actor: 'dev.kiran', action: 'source.connected', summary: 'LiteLLM callback on cx-gateway sends traces to ModelSure Cloud; bodies kept for 5% of records.', refs: ['src-litellm'] },
    { at: '2026-11-20T06:30:00Z', actor: 'dev.kiran', action: 'member.invited', summary: 'lead.meera invited as approver.', refs: ['lead.meera'] },
    { at: '2026-11-21T04:05:00Z', actor: 'lead.meera', action: 'member.joined', summary: 'lead.meera joined.', refs: ['lead.meera'] },
    { at: '2026-11-21T08:10:00Z', actor: 'modelsure', action: 'workloads.discovered', summary: '6 workloads from LiteLLM metadata and prompt fingerprints after the first 100 records of each.', refs: WIDS },
    { at: '2026-11-21T09:00:00Z', actor: 'modelsure', action: 'bench.built', summary: `6 benches (v1) from live traffic, ${WIDS.reduce((a, w) => a + buildBench(`${w}-v1`).spec.n, 0).toLocaleString('en-US')} cases; 2 critical (margin 2).`, refs: WIDS.map((w) => `${w}-v1`) },
    { at: '2026-11-22T11:00:00Z', actor: 'dev.kiran', action: 'labels.added', summary: `${cells.filter((c) => c.bench !== 'loan-eligibility-v2').reduce((a, c) => a + c.labels.length, 0)} A/B/tie labels on 5 benches.`, refs: WIDS.filter((w) => w !== 'loan-eligibility').map(current) },
    { at: '2026-11-25T09:00:00Z', actor: 'dev.kiran', action: 'watch.created', summary: 'Watch on all six benches: releases, price changes and retirements to #llm-models.', refs: ['watch-chat'] },
    { at: RAISE, actor: 'dev.kiran', action: 'capture.changed', summary: 'loan-eligibility body sample rate 5% → 20% (Hinglish share is rising).', refs: ['loan-eligibility'] },
    { at: '2026-12-01T00:00:00Z', actor: 'dev.kiran', action: 'budget.changed', summary: 'Eval budget for December: $600, allocated by share of spend, early stopping on.', refs: [] },
    { at: '2026-12-01T06:30:00Z', actor: 'modelsure', action: 'bench.refreshed', summary: `loan-eligibility refreshed to v2 (JS divergence ${bench_diffs[0].js_divergence} bits).`, refs: ['loan-eligibility-v2'] },
    { at: '2026-12-01T07:00:00Z', actor: 'dev.kiran', action: 'run.started', summary: `24 cells on 6 benches. Estimate shown before the run; December budget left $600.`, refs: s.runs.map((r) => r.id) },
    { at: s.runs.reduce((a, r) => (r.finished_at > a ? r.finished_at : a), ''), actor: 'modelsure', action: 'run.finished', summary: `${v.switch} switch, ${v.not_enough_evidence} not enough evidence, ${v.dont_switch} don't switch. ${stopped.length} runs stopped early, saving ${'$' + budget.saved_by_early_stop_usd.toFixed(2)}.`, refs: s.runs.map((r) => r.id) },
    { at: RUBRIC.updated_at, actor: 'dev.kiran', action: 'rubric.updated', summary: 'Rubric v1 for loan-eligibility: 3 criteria, double review 20%.', refs: ['loan-eligibility'] },
    { at: '2026-12-01T12:15:00Z', actor: 'dev.kiran', action: 'member.invited', summary: 'reviewer.zoya invited as reviewer for loan-eligibility (hi-Latn).', refs: ['reviewer.zoya'] },
    { at: assignment.assigned_at, actor: 'dev.kiran', action: 'review.assigned', summary: `${ASSIGN_N} cases of loan-eligibility-v2 × gemma-4-27b-it to reviewer.zoya, due ${assignment.due_on}.`, refs: [assignment.id, 'reviewer.zoya'] },
    { at: '2026-12-01T13:02:00Z', actor: 'reviewer.zoya', action: 'member.joined', summary: 'reviewer.zoya joined.', refs: ['reviewer.zoya'] },
    { at: signOff.recorded_at, actor: 'lead.meera', action: 'signoff.recorded', summary: `Decision recorded on "${plan.label.split(':')[0]}": ${moves.map((m) => `${m.workload_id} → ${m.to_contender_id}`).join(', ')}. Diff ${signOff.diff_sha256.slice(0, 8)}, not applied.`, refs: [signOff.id, ...moves.map((m) => m.run_id)] },
    { at: '2026-12-02T07:14:00Z', actor: 'modelsure', action: 'workloads.discovered', summary: 'New prompt fingerprint, proposed name fastag-recharge. Not yet named or benched.', refs: [] },
    { at: zoya[29].labelled_at, actor: 'reviewer.zoya', action: 'labels.added', summary: '30 labels on loan-eligibility-v2.', refs: ['loan-eligibility-v2', assignment.id] },
    { at: '2026-12-03T06:05:00Z', actor: 'dev.kiran', action: 'case.curated', summary: `${curation[0].case_id}: remove (near-duplicate), for v3.`, refs: [curation[0].id, curation[0].case_id] },
    { at: '2026-12-03T06:12:00Z', actor: 'dev.kiran', action: 'case.curated', summary: `${curation[1].case_id}: baseline answer is wrong, for v3.`, refs: [curation[1].id, curation[1].case_id] },
    { at: '2026-12-03T09:00:00Z', actor: 'dev.kiran', action: 'member.invited', summary: 'reviewer.arjun invited as reviewer for card-dispute.', refs: ['reviewer.arjun'] },
    { at: lastZoya.labelled_at, actor: 'reviewer.zoya', action: 'labels.added', summary: `${DONE - 30} labels on loan-eligibility-v2 (${DONE} of ${ASSIGN_N}).`, refs: ['loan-eligibility-v2', assignment.id] },
    { at: second.at(-1).labelled_at, actor: 'dev.kiran', action: 'labels.added', summary: `${second.length} second reviews on loan-eligibility-v2 since ${firstSecond.labelled_at.slice(11, 16)} UTC; agreement ${agreement[0].pct}% [${agreement[0].ci95_low}, ${agreement[0].ci95_high}] n=${agreement[0].double_reviewed}.`, refs: ['loan-eligibility-v2', assignment.id] },
    { at: '2026-12-03T12:40:00Z', actor: 'dev.kiran', action: 'case.curated', summary: `${curation[2].case_id}: approve after a reviewer split, for v3.`, refs: [curation[2].id, curation[2].case_id] },
    { at: '2026-12-04T03:00:00Z', actor: 'modelsure', action: 'bench.built', summary: `Refresh proposed for upi-failure: v2 from today's traffic (JS divergence ${upiF.js_divergence} bits, threshold ${JS_THRESHOLD}).`, refs: ['upi-failure-v2'] },
  ].sort((a, b) => a.at.localeCompare(b.at));

  scenario('live-capture', 'Live capture: two weeks of production traffic on ModelSure Cloud', 'The chat team connected the LiteLLM callback to ModelSure Cloud on 2026-11-20. Six benches are built and kept current from live traffic, capture is sampled per workload, and runs spend from a monthly eval budget with early stopping. A reviewer works through a loan-eligibility queue under a rubric with double review, an editor curates the bench for its next version, and an approver has recorded one decision. upi-failure has a proposed refresh; a new workload is waiting to be named.', AS_OF, {
    org: org(['cx-bots'], 'ModelSure Cloud', workloads), sources: [src], workloads, contenders: sc1.contenders, snapshots: [s], cases,
    watches: [watch], watch_events, bench_diffs, activity,
    deployment, members, capture, budget, live, rubrics: [RUBRIC], review_assignments: [assignment], agreement, curation, sign_offs: [signOff],
  });
  SCEN['live-capture'].benches = benches;
  NS = ''; SPEND_SCALE = 1;
}

// ============================================================ v3: plain names, dashboard, onboarding (docs/12-plain-language-and-cloud.md §7)
// Computed from the finished scenario JSON only (after every v1/v2 figure is fixed), so no earlier output changes.
const DAY = 86_400_000;
/** Whole calendar days from the date of `from` to the date of `to` (UTC). */
const dayDiff = (from, to) => Math.round((Date.parse(to.slice(0, 10)) - Date.parse(from.slice(0, 10))) / DAY);
const addDays = (d, k) => new Date(Date.parse(d.slice(0, 10)) + k * DAY).toISOString().slice(0, 10);
const RETIRING_WITHIN_DAYS = 90, CHEAPER_PCT = -10, CHANGES_DAYS = 14;

/** WorkloadStatus per docs/12 §6.3 (first match wins). */
function workloadStatuses(sc) {
  const snap = sc.snapshots.at(-1), cp = snap.cost_projection, asOf = sc.as_of;
  const benchOf = Object.fromEntries(sc.benches.map((b) => [b.id, b])), stateOf = Object.fromEntries(snap.bench_states.map((b) => [b.bench_id, b]));
  const sos = [...(sc.sign_offs || [])].sort((a, b) => b.recorded_at.localeCompare(a.recorded_at));   // latest first
  const byCost = (a, b) => a.cost_delta_pct - b.cost_delta_pct || a.contender_id.localeCompare(b.contender_id);
  return sc.workloads.map((w) => {
    const bw = cp.by_workload.find((x) => x.workload_id === w.id), runs = snap.runs.filter((r) => r.bench_id === w.current_bench_id).sort(byCost);
    const monthlyOf = (cid) => (cid ? bw?.per_contender_monthly_usd[cid] ?? null : null);
    const st = { workload_id: w.id, kind: 'right_model', current_contender_id: w.baseline_contender_id, model_id: null, model_verdict: null, tag: null,
      monthly_now_usd: bw ? bw.baseline_monthly_usd : w.monthly_cost_usd, monthly_model_usd: null,
      retires_on: w.baseline_retires_on, days_left: w.baseline_retires_on ? dayDiff(asOf, w.baseline_retires_on) : null,
      unsettled_model_id: null, unsettled_saving_usd: null, reviews_left: null, review_model_id: null, assignment_id: null,
      sign_off_id: null, approver: null, decided_on: null, traffic_still_on_current: null };
    if (!runs.length) return { ...st, kind: 'no_results' };
    // reviews: an open assignment on this benchmark, else the labels still wanted
    const asg = (sc.review_assignments || []).find((a) => a.bench_id === w.current_bench_id && a.status === 'open');
    if (asg) Object.assign(st, { reviews_left: asg.case_ids.length - asg.done, review_model_id: asg.contender_id, assignment_id: asg.id });
    else { const left = (benchOf[w.current_bench_id].label_target ?? 0) - (stateOf[w.current_bench_id]?.label_count ?? 0); if (left > 0) st.reviews_left = left; }
    const setModel = (cid) => { const r = runs.find((x) => x.contender_id === cid); st.model_id = cid; st.model_verdict = r ? r.verdict : null; st.monthly_model_usd = monthlyOf(cid); };
    const unsettled = () => {
      const m = runs.find((r) => r.contender_id === st.model_id);
      const u = runs.find((r) => r.verdict === 'not_enough_evidence' && r.cost_delta_pct <= CHEAPER_PCT && (!m || r.cost_delta_pct < m.cost_delta_pct));
      if (u) { st.unsettled_model_id = u.contender_id; st.unsettled_saving_usd = round(st.monthly_now_usd - monthlyOf(u.contender_id)); }
    };
    const so = sos.find((s) => s.moves.some((m) => m.workload_id === w.id));
    if (so) {
      const mv = so.moves.find((m) => m.workload_id === w.id);
      setModel(mv.to_contender_id);
      return { ...st, kind: 'decided', model_verdict: mv.verdict, tag: mv.least_bad ? 'closest option' : null, sign_off_id: so.id, approver: so.approver,
        decided_on: so.recorded_at.slice(0, 10), traffic_still_on_current: w.baseline_contender_id === mv.from_contender_id };
    }
    if (st.days_left !== null && st.days_left >= 0 && st.days_left <= RETIRING_WITHIN_DAYS) {
      setModel(snap.rankings.find((r) => r.workload_id === w.id).best_contender_id);
      st.tag = st.model_verdict === 'switch' ? 'best available' : 'closest option';
      unsettled();
      return { ...st, kind: 'retiring' };
    }
    const sw = runs.find((r) => r.verdict === 'switch' && r.cost_delta_pct <= CHEAPER_PCT);
    if (sw) { setModel(sw.contender_id); unsettled(); return { ...st, kind: 'better_option' }; }
    const ne = runs.find((r) => r.verdict === 'not_enough_evidence' && r.cost_delta_pct <= CHEAPER_PCT);
    if (ne) { setModel(ne.contender_id); return { ...st, kind: 'needs_review' }; }
    return st;
  });
}

/** What needs you (docs/12 §6.4), oldest due first. */
function needsYou(sc, statuses, extra = []) {
  const snap = sc.snapshots.at(-1), items = [], wl = Object.fromEntries(sc.workloads.map((w) => [w.id, w]));
  const item = (o) => ({ id: o.id, kind: o.kind, workload_ids: o.workload_ids || [], model_id: o.model_id ?? null, ref: o.ref ?? null, at: o.at, due_on: o.due_on ?? null, count: o.count ?? null, total: o.total ?? null, pct: o.pct ?? null });
  for (const a of sc.review_assignments || []) if (a.status === 'open') {
    const b = sc.benches.find((x) => x.id === a.bench_id);
    items.push(item({ id: `ny-review-${a.id}`, kind: 'review', workload_ids: [b.workload_id], model_id: a.contender_id, ref: a.id, at: a.assigned_at, due_on: a.due_on, count: a.case_ids.length - a.done, total: a.case_ids.length }));
  }
  // retiring workloads whose best available is proven as good: one item per model to move to
  const dec = statuses.filter((s) => s.kind === 'retiring' && s.tag === 'best available');
  for (const mid of [...new Set(dec.map((s) => s.model_id))]) {
    const ws = dec.filter((s) => s.model_id === mid), runs = snap.runs.filter((r) => r.contender_id === mid && ws.some((s) => wl[s.workload_id].current_bench_id === r.bench_id));
    items.push(item({ id: `ny-decision-${mid}`, kind: 'decision', workload_ids: ws.map((s) => s.workload_id), model_id: mid, at: runs.reduce((a, r) => (r.finished_at > a ? r.finished_at : a), ''), due_on: ws.map((s) => s.retires_on).sort()[0] }));
  }
  // recorded switches the traffic has not followed yet; due by the current model's first price change or retirement
  for (const so of sc.sign_offs || []) {
    const ws = statuses.filter((s) => s.kind === 'decided' && s.sign_off_id === so.id && s.traffic_still_on_current);
    if (!ws.length) continue;
    const cur = ws[0].current_contender_id, mid = sc.contenders.find((c) => c.id === cur).model_id;
    const dates = [...snap.cost_projection.scheduled.filter((x) => x.model_id === mid).map((x) => x.effective_on), ...ws.map((s) => s.retires_on).filter(Boolean)].sort();
    items.push(item({ id: `ny-apply-${so.id}`, kind: 'apply_decision', workload_ids: ws.map((s) => s.workload_id), model_id: cur, ref: so.id, at: so.recorded_at, due_on: dates[0] || null }));
  }
  for (const w of sc.live?.workloads || []) if (w.freshness.status === 'refresh_proposed') {
    const pb = sc.benches.find((b) => b.id === w.freshness.proposed_bench_id);
    items.push(item({ id: `ny-refresh-${w.workload_id}`, kind: 'refresh', workload_ids: [w.workload_id], ref: pb.id, at: pb.created_at }));
  }
  for (const x of sc.live?.new_workloads || []) items.push(item({ id: `ny-new-${x.proposed_name}`, kind: 'new_workload', ref: x.proposed_name, at: x.first_seen_at, pct: x.share_pct }));
  for (const m of sc.members || []) if (m.joined_at === null) items.push(item({ id: `ny-invite-${m.handle}`, kind: 'invite_pending', workload_ids: m.workload_ids || [], ref: m.handle, at: m.invited_at }));
  if (sc.budget?.held_runs.length) items.push(item({ id: 'ny-budget', kind: 'budget', ref: null, at: sc.budget.held_runs.map((h) => h.held_at).sort()[0], count: sc.budget.held_runs.length }));
  for (const s of sc.sources) if (['degraded', 'paused'].includes(s.status)) items.push(item({ id: `ny-source-${s.id}`, kind: 'source_issue', workload_ids: sc.workloads.filter((w) => w.source_id === s.id).map((w) => w.id), ref: s.id, at: s.last_seen_at, count: Math.floor((Date.parse(sc.as_of) - Date.parse(s.last_seen_at)) / 3_600_000) }));
  items.push(...extra.map(item));
  return items.sort((a, b) => (a.due_on || '9999') .localeCompare(b.due_on || '9999') || a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

/** What changed in the last 14 days (docs/12 §6.4), newest first. */
function changes(sc) {
  const snap = sc.snapshots.at(-1), asOf = sc.as_of, from = Date.parse(asOf) - CHANGES_DAYS * DAY, inWin = (t) => Date.parse(t) >= from && Date.parse(t) <= Date.parse(asOf);
  const wOfBench = (bid) => sc.benches.find((b) => b.id === bid).workload_id, out = [];
  const ch = (o) => ({ id: o.id, kind: o.kind, at: o.at, model_ids: o.model_ids || [], workload_ids: o.workload_ids || [], ref: o.ref ?? null, figures: o.figures || {} });
  const usesModel = (mid) => sc.workloads.filter((w) => sc.contenders.find((c) => c.id === w.baseline_contender_id).model_id === mid).map((w) => w.id);
  for (const m of MODELS) {
    if (!m.released_on) continue;
    const ev = sc.watch_events.find((e) => e.kind === 'released' && e.model_ids.includes(m.id)), at = ev ? ev.detected_at : `${m.released_on}T00:00:00Z`;
    if (!inWin(at)) continue;
    const cids = sc.contenders.filter((c) => c.model_id === m.id && c.role === 'contender').map((c) => c.id), runs = snap.runs.filter((r) => cids.includes(r.contender_id));
    const c = counts(runs);
    out.push(ch({ id: `chg-released-${m.id}`, kind: 'model_released', at, model_ids: [m.id], workload_ids: runs.map((r) => wOfBench(r.bench_id)), ref: ev?.id,
      figures: runs.length ? { switch: c.switch, not_enough_evidence: c.not_enough_evidence, dont_switch: c.dont_switch, ...(ev ? { usd: ev.spend_usd } : {}) } : {} }));
  }
  for (const ev of sc.watch_events) {
    if (!inWin(ev.detected_at)) continue;
    if (ev.kind === 'repriced') for (const mid of ev.model_ids) { const m = MODEL[mid]; out.push(ch({ id: `chg-price-${ev.id}-${mid}`, kind: 'price_change', at: ev.detected_at, model_ids: [mid], workload_ids: usesModel(mid), ref: ev.id, figures: { ratio: round(m.scheduled_price.input_price_per_m / m.input_price_per_m, 2) } })); }
    if (ev.kind === 'retiring') out.push(ch({ id: `chg-retire-${ev.id}`, kind: 'retirement_announced', at: ev.detected_at, model_ids: ev.model_ids, workload_ids: [...new Set(ev.model_ids.flatMap(usesModel))], ref: ev.id }));
    if (ev.kind !== 'released' && ev.run_ids.length) {
      const runs = sc.snapshots.flatMap((s) => s.runs).filter((r) => ev.run_ids.includes(r.id));
      for (const cid of [...new Set(runs.map((r) => r.contender_id))]) {
        const rs = runs.filter((r) => r.contender_id === cid);
        out.push(ch({ id: `chg-tested-${ev.id}-${cid}`, kind: 'tested', at: rs.reduce((a, r) => (r.finished_at > a ? r.finished_at : a), ''), model_ids: [cid], workload_ids: [...new Set(rs.map((r) => wOfBench(r.bench_id)))], ref: ev.id, figures: { usd: runsSpend(rs) } }));
      }
    }
  }
  for (const so of sc.sign_offs || []) if (inWin(so.recorded_at)) out.push(ch({ id: `chg-decision-${so.id}`, kind: 'decision_recorded', at: so.recorded_at, model_ids: [...new Set(so.moves.map((m) => m.to_contender_id))], workload_ids: so.moves.map((m) => m.workload_id), ref: so.id }));
  for (const d of sc.bench_diffs) {
    const to = sc.benches.find((b) => b.id === d.to_bench_id);
    if (inWin(d.created_at) && sc.workloads.some((w) => w.current_bench_id === to.id)) out.push(ch({ id: `chg-refreshed-${to.id}`, kind: 'benchmark_refreshed', at: d.created_at, workload_ids: [to.workload_id], ref: to.id, figures: { version: to.version } }));
  }
  for (const x of sc.live?.new_workloads || []) if (inWin(x.first_seen_at)) out.push(ch({ id: `chg-found-${x.proposed_name}`, kind: 'workload_found', at: x.first_seen_at, ref: x.proposed_name, figures: { pct: x.share_pct } }));
  for (const w of sc.live?.workloads || []) if (w.freshness.status === 'drifting') out.push(ch({ id: `chg-traffic-${w.workload_id}`, kind: 'traffic_changing', at: w.freshness.checked_at, workload_ids: [w.workload_id], ref: w.freshness.bench_id, figures: { pct: w.freshness.covers_pct } }));
  return out.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
}

/** Daily series for Home's charts (live-capture): provider spend with a weekday pattern averaging monthly_cost_usd / 30;
 *  requests from capture.records_per_day from the moment the source connected; kept in full at each day's sampling rate;
 *  testing spend = run_cost_usd of runs started that day. */
const WEEKDAY = [0.85, 1.06, 1.08, 1.05, 1.04, 1.02, 0.90];   // Sun..Sat, mean 1
function dashboardSeries(sc, rateChanges) {
  const src = [...sc.sources].sort((a, b) => a.connected_at.localeCompare(b.connected_at))[0];
  const first = src.connected_at.slice(0, 10), last = addDays(sc.as_of, -1), n = Math.min(30, dayDiff(first, last) + 1);
  const days = Array.from({ length: n }, (_, i) => addDays(last, i - n + 1));
  const cover = (d) => Math.max(0, Math.min(1, (Date.parse(d) + DAY - Date.parse(src.connected_at)) / DAY));
  const shape = (w) => { const r = rngFor(`series:${sc.id}:${w.id}`); const g = days.map((d) => WEEKDAY[new Date(d).getUTCDay()] * (1 + 0.04 * gauss(r))); const m = g.reduce((a, x) => a + x, 0) / g.length; return g.map((x) => x / m); };
  const rateOn = (w, d) => {  // share of the day at each sampling rate
    const cap = sc.capture.workloads.find((x) => x.workload_id === w.id), ch = rateChanges[w.id];
    if (!ch) return cap.sample_rate;
    const t0 = Date.parse(d), t = Math.max(0, Math.min(1, (Date.parse(ch.at) - t0) / DAY));
    return t * ch.from + (1 - t) * cap.sample_rate;
  };
  const req = days.map(() => 0), kept = days.map(() => 0);
  const spend_by_workload = sc.workloads.map((w) => {
    const g = shape(w), rpd = sc.capture.workloads.find((x) => x.workload_id === w.id).records_per_day;
    const cw = days.reduce((x, d, i) => x + cover(d) * g[i], 0) / days.reduce((x, d) => x + cover(d), 0);   // requests start when the source connected
    days.forEach((d, i) => { const k = Math.round((rpd * cover(d) * g[i]) / cw); req[i] += k; kept[i] += Math.round(k * rateOn(w, d)); });
    return { workload_id: w.id, usd: g.map((x) => round((w.monthly_cost_usd / 30) * x)) };
  });
  const runs = sc.snapshots.flatMap((s) => s.runs).filter((r) => !r.cached);
  return { days, spend_by_workload, requests: req, kept_in_full: kept, testing_usd: days.map((d) => round(runs.filter((r) => r.started_at.startsWith(d)).reduce((a, r) => a + r.run_cost_usd, 0))) };
}

function dashboardOf(sc, o = {}) {
  const snap = sc.snapshots.at(-1), cp = snap.cost_projection, statuses = workloadStatuses(sc);
  const plan = cp.plans.find((p) => p.kind === 'cheapest_safe') || null, sched = [...cp.scheduled].sort((a, b) => a.effective_on.localeCompare(b.effective_on))[0];
  return {
    as_of: sc.as_of, workloads: statuses,
    spend: { now_usd: cp.current_monthly_usd, scheduled: sched ? { model_id: sched.model_id, effective_on: sched.effective_on, usd: sched.monthly_usd } : null,
      best_plan_id: plan ? plan.id : null, best_usd: plan ? plan.monthly_usd : null,
      best_low_usd: plan ? round(cp.current_monthly_usd - plan.savings_high_usd) : null, best_high_usd: plan ? round(cp.current_monthly_usd - plan.savings_low_usd) : null,
      decided_saving_usd: round(statuses.filter((s) => s.kind === 'decided').reduce((a, s) => a + s.monthly_now_usd - s.monthly_model_usd, 0)) },
    needs_you: needsYou(sc, statuses, o.extraNeeds || []), changes: changes(sc), series: o.series || null,
  };
}

// ------------------------------------------------------------ plain Slack message and PR comment (docs/12 §3.1, §3.4–§3.6)
const halfAway = (x) => Math.sign(x) * Math.round(Math.abs(x));
const costWords = (pct) => { const x = halfAway(pct); return Math.abs(x) < 2 ? 'about the same cost' : x < 0 ? `${-x}% cheaper` : `${x}% pricier`; };
const qpts = (x) => { const s = Math.abs(x).toFixed(1); return (s === '0.0' ? '' : x < 0 ? '−' : '+') + s; };
const isAre = (k) => (k === 1 ? 'is' : 'are');
/** Plain "why" for one run (§3.4): switch → headline; don't switch → "Worse: " + reason; not enough evidence → "Can't tell yet. " + next step. */
function plainWhy(sc, snap, r) {
  const b = sc.benches.find((x) => x.id === r.bench_id), n = r.n, cb = r.check_breakdown;
  if (r.verdict === 'switch') return r.ci_low > 0 ? 'Better than your current model.' : 'As good as your current model.';
  if (r.verdict === 'not_enough_evidence') {
    const asg = (sc.review_assignments || []).find((a) => a.bench_id === b.id && a.contender_id === r.contender_id && a.status === 'open');
    const k = asg ? asg.case_ids.length - asg.done : (b.label_target ?? 0) - snap.bench_states.find((s) => s.bench_id === b.id).label_count;
    return `Can't tell yet. ${k > 0 ? `Review ${k} cases to get an answer.` : 'Needs more test cases to decide.'}`;
  }
  const fails = [...Object.entries(cb.rule_failures).map(([id, k]) => ({ id, k, rule: 0 })), ...Object.entries(cb.failed_checks).map(([id, k]) => ({ id, k, rule: 1 }))]
    .sort((a, b2) => b2.k - a.k || a.rule - b2.rule || a.id.localeCompare(b2.id));
  if (!fails.length) return `Worse: the AI judge preferred your current model in ${cb.judged_worse} of ${n} test cases.`;
  const f = fails[0], ck = b.checks.find((c) => c.id === f.id);
  return `Worse: ${f.rule ? 'fails' : 'breaks'} ${ck.plain_name} in ${f.k} of ${n} test cases.`;
}
/** Simple Slack text for a release event (§3.5). */
function plainReleaseSlack(sc, ev) {
  const snap = sc.snapshots.at(-1), cp = snap.cost_projection, mid = ev.model_ids[0];
  const runs = snap.runs.filter((r) => ev.run_ids.includes(r.id)), wOf = (r) => sc.benches.find((b) => b.id === r.bench_id).workload_id;
  const cur = sc.contenders.find((c) => c.role === 'baseline').id, by = (v) => runs.filter((r) => r.verdict === v);
  const sw = by('switch'), ne = by('not_enough_evidence'), ds = by('dont_switch');
  const cut = sw.map((r) => -halfAway(r.cost_delta_pct)), lo = Math.min(...cut), hi = Math.max(...cut);
  const spend = (r) => sc.workloads.find((w) => w.id === wOf(r)).monthly_cost_usd;   // largest share of spend first
  const neNames = [...ne].sort((a, b) => spend(b) - spend(a) || wOf(a).localeCompare(wOf(b))).map(wOf);
  const swIds = new Set(sw.map(wOf));
  const moved = cp.by_workload.reduce((a, w) => a + (swIds.has(w.workload_id) ? w.per_contender_monthly_usd[mid] : w.baseline_monthly_usd), 0);
  const sched = [...cp.scheduled].sort((a, b) => a.effective_on.localeCompare(b.effective_on))[0], sm = sched && MODEL[sched.model_id];
  const ratio = sm ? sm.scheduled_price.input_price_per_m / sm.input_price_per_m : null;
  return [
    `${mid} was released on ${MODEL[mid].released_on}. ModelSure tested it on your ${runs.length} workloads: ${money(ev.spend_usd)} on your keys.`,
    '',
    `${sw.length} can switch${sw.length ? `: as good as your current model (${cur}) and ${lo === hi ? lo : `${lo}–${hi}`}% cheaper` : ''}.`,
    `${ne.length} can't tell yet${ne.length ? `: ${neNames.slice(0, 3).join(', ')}${ne.length > 3 ? ` and ${ne.length - 3} more` : ''}` : ''}.`,
    `${ds.length} ${isAre(ds.length)} worse.`,
    '',
    `Moving the ${sw.length} brings your bill to about ${money(moved)} a month, from ${money(cp.current_monthly_usd)} today` + (sched ? `\nand ${money(sched.monthly_usd)} from ${sched.effective_on}, when ${sched.model_id} ${ratio === 2 ? 'doubles in price' : 'changes price'}.` : '.'),
    'Open in ModelSure · Copy the config change · Show the numbers',
  ].join('\n');
}
/** Simple PR comment for a release event (§3.6), with the numbers behind <details>. */
function plainReleasePr(sc, ev) {
  const snap = sc.snapshots.at(-1), mid = ev.model_ids[0], cur = sc.contenders.find((c) => c.role === 'baseline').id;
  const runs = snap.runs.filter((r) => ev.run_ids.includes(r.id)), wOf = (r) => sc.benches.find((b) => b.id === r.bench_id);
  const sorted = [...runs].sort((a, b) => VORDER2[a.verdict] - VORDER2[b.verdict] || a.cost_delta_pct - b.cost_delta_pct || wOf(a).workload_id.localeCompare(wOf(b).workload_id));
  const c = counts(runs), retires = [...new Set(sc.workloads.map((w) => w.baseline_retires_on).filter(Boolean))].sort()[0];
  const answer = { switch: 'switch', not_enough_evidence: 'not enough evidence', dont_switch: "don't switch" };
  const tc = (r) => { const N = wOf(r).case_count; return r.n < N ? `${r.n.toLocaleString('en-US')} of ${N.toLocaleString('en-US')}, stopped early` : N.toLocaleString('en-US'); };
  return [
    `### ModelSure · ${mid} on ${runs.length} workloads`,
    `${c.switch} can switch, ${c.not_enough_evidence} can't tell yet, ${c.dont_switch} ${isAre(c.dont_switch)} worse. Compared with ${cur} on your own traffic.`,
    '',
    '| workload | answer | cost | why |', '|---|---|---|---|',
    ...sorted.map((r) => `| ${wOf(r).workload_id} | ${answer[r.verdict]} | ${costWords(r.cost_delta_pct)} | ${plainWhy(sc, snap, r)} |`),
    '',
    `This PR moves the ${c.switch} workloads that can switch.${retires ? ` The rest stay on ${cur} and must move before ${retires}.` : ''}`,
    '',
    '<details><summary>Show the numbers</summary>',
    '',
    '| workload | quality vs current [likely range] | allowed drop | test cases | answer |', '|---|---|---|---|---|',
    ...sorted.map((r) => `| ${wOf(r).workload_id} | ${qpts(r.quality_diff_pts)} [${qpts(r.ci_low)}, ${qpts(r.ci_high)}] | ${r.margin_pts}${r.margin_pts === 2 ? ' (strict)' : ''} | ${tc(r)} | ${answer[r.verdict]} |`),
    '',
    `How this was measured: Paired comparison on the same test cases. Likely ranges at the ${round(100 * snap.fdr.ci_level, 1)}% level, widened because ${snap.fdr.cells} results were compared at once (false discovery rate ${snap.fdr.q}). [Read more](https://modelsure.dev/docs/statistics/overview).`,
    '',
    '</details>',
    '',
    c.dont_switch ? `Check: failed (${c.dont_switch} workload${c.dont_switch === 1 ? '' : 's'} worse than your current model)` : 'Check: passed',
  ].join('\n');
}
const VORDER2 = { switch: 0, not_enough_evidence: 1, dont_switch: 2 };   // §3.4 row order

// ------------------------------------------------------------ 8. onboarding (docs/12 §5, §7.3)
// Halden Payments, a new Cloud organisation (Halden Group's payments team), on the morning it signs up: LiteLLM callback,
// three workloads on gpt-5.4, two models chosen, a first run capped at 150 test cases per workload. Judge-only throughout.
{
  NS = 'ob:';
  const T = (hm) => `2026-12-04T${hm}:00Z`, AS_OF = T('11:00');
  C('gpt-5.4', 'gpt-5.4', 'openai-compatible', { prompt: 'pay-v3' });
  const CHOSEN = ['gpt-5.4-mini', 'qwen3.5-32b-instruct'];
  PROFILES.pay = {};
  Object.assign(OVERRIDES, {
    'refund-status:gpt-5.4-mini': { x: 0, r: 0, j: 0.02, b: 0.6, w: 0.2, fixed: true },
    'refund-status:qwen3.5-32b-instruct': { x: 0.01, r: 0.02, j: 0.08, b: 0.3, w: 0.45, fixed: true },
    'chargeback-summary:gpt-5.4-mini': { x: 0.005, r: 0.01, j: 0.08, b: 0.3, w: 0.45, fixed: true },
    'chargeback-summary:qwen3.5-32b-instruct': { x: 0.02, r: 0.14, j: 0.1, b: 0.2, w: 0.55, fixed: true },
    'merchant-faq:gpt-5.4-mini': { x: 0, r: 0.22, j: 0.05, b: 0.35, w: 0.4, fixed: true },
    'merchant-faq:qwen3.5-32b-instruct': { x: 0.01, r: 0.26, j: 0.06, b: 0.25, w: 0.5, fixed: true },
  });
  const PAY = [
    ['refund-status', REFUND_STATUS, 'chat', 'Tell merchants and their customers where a refund is and when the money arrives.', 5200, 'rule-refund-timeline', [['customer', 0.7], ['merchant', 0.3]]],
    ['chargeback-summary', CHARGEBACK_SUMMARY, 'extraction', 'Summarise a card chargeback for the merchant: reason code, deadline and the evidence to send.', 3100, 'rule-reason-code', [['visa', 0.45], ['mastercard', 0.35], ['rupay', 0.2]]],
    ['merchant-faq', MERCHANT_FAQ, 'chat', 'Answer merchant questions about fees, settlement, payment links and the dashboard.', 2600, 'rule-fee-disclosure', [['fees', 0.5], ['settlement', 0.3], ['links', 0.2]]],
  ];
  const WIDS = PAY.map((x) => x[0]);
  for (const [id, W, type, desc, spend, rule, strata] of PAY) {
    WORKLOADS[id] = { id, name: id, team_id: 'payments', source_id: 'src-litellm-pay', task_type: type, description: desc, baseline: 'gpt-5.4', critical: false, replay_level: 'single-call', spend };
    const sp = { id: `${id}-v1`, workload_id: id, version: 1, group: 'pay', created_at: T('10:15'), n: 150, critical: false,
      strata: strata.map(([sid, share]) => ({ id: sid, share, match: (x) => x.who === sid })), system: W.system, tools: null, checks: W.checks,
      render: scenarioRenderer(W, rule, jsonFence), universe: CHOSEN, label_pool: CHOSEN, labels_k: 0, labelled_at: null, self_j: 0.03, noise_at: T('10:16') };
    sp.ruleChecks = sp.checks.filter((c) => c.kind === 'rule');
    BENCH_SPECS[NS + sp.id] = sp;
  }
  const s = snapshot('current', 'First results', AS_OF, WIDS.map((w) => ({ bench: `${w}-v1`, contenders: CHOSEN, labels: [] })), { runs_at: T('10:20') });
  const { cases, workloads } = finishSnapshot(s, WIDS, { k: 10 });
  const team = { id: 'payments', name: 'Payments', stack: 'LiteLLM gateway → OpenAI' };
  const orgObj = { id: 'halden-payments', name: 'Halden Payments', deployment: 'ModelSure Cloud', monthly_llm_spend_usd: round(workloads.reduce((a, w) => a + w.monthly_cost_usd, 0)), teams: [team] };
  // traffic: the callback is rolled out pod by pod, so the first 100 requests take a few minutes; then full volume
  const FIRST = T('08:14'), FULL = T('08:20'), RATE = 0.05;
  const arrivals = [['08:14', 1], ['08:15', 9], ['08:16', 23], ['08:17', 37], ['08:18', 61], ['08:19', 84], ['08:20', 112]].map(([hm, n]) => ({ at: T(hm), requests: n }));
  const perDay = workloads.reduce((a, w) => a + w.monthly_volume / 30, 0), since = (t) => (Date.parse(t) - Date.parse(FULL)) / DAY;
  const records = 112 + Math.round(perDay * since(AS_OF));
  const src = { id: 'src-litellm-pay', kind: 'litellm-callback', name: 'LiteLLM gateway · otel callback (payments-gateway)', team_id: 'payments', status: 'connected', records_ingested: records, bodies_captured: Math.round(records * RATE),
    content_capture: 'sampled', sample_rate: RATE, connected_at: T('08:12'), last_seen_at: T('10:59'), replay_gaps: [] };
  // each benchmark needs 150 requests kept in full before it is frozen at 10:15
  for (const w of workloads) { const kept = (w.monthly_volume / 30) * since(T('10:15')) * RATE; if (kept < 150) throw new Error(`onboarding: ${w.id} has only ${kept.toFixed(0)} requests kept in full by 10:15`); }
  const est = runEstimate({ benches: s.benches }, s, s.benches.map((b) => b.id), 100);
  const sc1 = { contenders: contenderList(['gpt-5.4'], CHOSEN).map((c) => ({ ...c, prompt_version: 'pay-v3' })), snapshots: [s] };
  const deployment = { mode: 'cloud', version: '0.4.0', app_url: 'https://app.modelsure.dev', ingest_url: 'https://ingest.us.modelsure.dev/ingest/v1/traces', region: null, license: null,
    provider_keys: providerKeys(sc1, 'encrypted', T('08:30'), 'dev.asha') };
  const member = { handle: 'dev.asha', name: 'Asha Example', email: 'asha.example@halden-payments.example', role: 'admin', access: 'account', workload_ids: null, languages: [], invited_by: 'modelsure', invited_at: T('08:05'), joined_at: T('08:05'), preferences: { detail: 'simple' } };
  const partial = { id: 'onboarding', sources: [src], workloads, benches: s.benches };
  const live = liveState(partial, { as_of: AS_OF, day_start: '2026-12-04T00:00:00Z', default_rate: RATE });
  // today = since the callback went live, not since midnight
  for (const w of live.workloads) { w.records_today = Math.round((workloads.find((x) => x.id === w.workload_id).monthly_volume / 30) * since(AS_OF)); w.bodies_today = Math.round(w.records_today * RATE);
    const fr = freshness(s.benches.find((b) => b.id === w.freshness.bench_id), Object.fromEntries(s.benches.find((b) => b.id === w.freshness.bench_id).strata.map((x) => [x.id, x.share_of_traffic_pct / 100])), w.bodies_today, `onboarding:${w.workload_id}`, AS_OF); w.freshness = fr; }
  live.records_today = live.workloads.reduce((a, w) => a + w.records_today, 0); live.bodies_today = live.workloads.reduce((a, w) => a + w.bodies_today, 0);
  const budget = evalBudget({ ...partial, snapshots: [s] }, { month: '2026-12', monthly_usd: 100, early_stop: true });
  const next = runEstimate({ benches: s.benches }, s, s.benches.map((b) => b.id), 100 - budget.spent_usd);
  live.next_run = { at: '2026-12-07T02:00:00Z', kind: 'scheduled', bench_ids: s.benches.map((b) => b.id), estimate: next };
  budget.committed_usd = next.usd;
  const capture = captureFromSources({ ...partial }, { default_rate: RATE, max: 500_000 });
  // model suggestions: list prices on gpt-5.4's own token mix across the three benchmarks
  const tokIn = s.benches.reduce((a, b) => a + b.baseline_tokens.input_total, 0), tokOut = s.benches.reduce((a, b) => a + b.baseline_tokens.output_total, 0);
  const listDelta = (mid) => { const m = MODEL[mid], b = MODEL['gpt-5.4']; return round(100 * ((tokIn * m.input_price_per_m + tokOut * m.output_price_per_m) / (tokIn * b.input_price_per_m + tokOut * b.output_price_per_m) - 1), 1); };
  const cheaper = (mid) => `about ${Math.round(-listDelta(mid))}% cheaper per request at list price`;
  const keyFor = (mid) => deployment.provider_keys.some((k) => k.provider === MODEL[mid].provider || (k.provider === 'gateway' && MODEL[mid].open_weight));
  const suggestions = [
    { model_id: 'gpt-5.4-mini', group: 'cheaper', reason: cheaper('gpt-5.4-mini'), est_cost_delta_pct: listDelta('gpt-5.4-mini'), preselected: true, provider_key_present: keyFor('gpt-5.4-mini') },
    { model_id: 'claude-haiku-5-5', group: 'cheaper', reason: cheaper('claude-haiku-5-5'), est_cost_delta_pct: listDelta('claude-haiku-5-5'), preselected: false, provider_key_present: keyFor('claude-haiku-5-5') },
    // not preselected: a fair test of a Google model against an OpenAI one needs an AI judge from a third provider (Anthropic), and there is no Anthropic key yet
    { model_id: 'gemini-3.7-flash', group: 'newer', reason: `released ${MODEL['gemini-3.7-flash'].released_on}`, est_cost_delta_pct: listDelta('gemini-3.7-flash'), preselected: false, provider_key_present: keyFor('gemini-3.7-flash') },
    { model_id: 'qwen3.5-32b-instruct', group: 'open_weight', reason: 'you can run it yourself', est_cost_delta_pct: listDelta('qwen3.5-32b-instruct'), preselected: true, provider_key_present: keyFor('qwen3.5-32b-instruct') },
  ];
  // workloads found at 08:20, from the first 112 requests (split by volume)
  const shareOf = workloads.map((w) => w.monthly_volume), totV = shareOf.reduce((a, x) => a + x, 0);
  const found = workloads.map((w, i) => ({ workload_id: w.id, requests: Math.round((112 * shareOf[i]) / totV), example_case_id: cases.find((c) => c.bench_id === w.current_bench_id).id }));
  found[0].requests += 112 - found.reduce((a, x) => a + x.requests, 0);
  const onboarding = { step: 'results', org_name: 'Halden Payments', email: member.email,
    connect: { via: 'litellm', key_last4: '4f2a', first_request_at: FIRST, arrivals },
    workloads_found: found, suggestions, chosen_model_ids: CHOSEN, suggested_monthly_usd: 100, first_run: { estimate: est, run_ids: s.runs.map((r) => r.id) } };
  const account = { user: { name: member.name, email: member.email, handle: member.handle },
    orgs: [{ id: 'halden-payments', name: 'Halden Payments', role: 'admin' }, { id: 'halden', name: 'Halden Group', role: 'viewer' }], current_org_id: 'halden-payments',
    usage: { month: '2026-12', workloads_watched: workloads.length, requests_captured: records, members: 1, testing_usd: budget.spent_usd }, billing: { connected: false, plan: null } };
  const v = counts(s.runs);
  const activity = [
    { at: T('08:05'), actor: 'dev.asha', action: 'member.joined', summary: 'Halden Payments created on ModelSure Cloud.', refs: ['dev.asha'] },
    { at: T('08:12'), actor: 'dev.asha', action: 'source.connected', summary: 'LiteLLM callback on payments-gateway sends traces to ModelSure Cloud; 5% of requests kept in full.', refs: [src.id] },
    { at: T('08:20'), actor: 'modelsure', action: 'workloads.discovered', summary: `3 workloads found in the first 112 requests: ${WIDS.join(', ')} (gpt-5.4).`, refs: WIDS },
    ...deployment.provider_keys.map((k, i) => ({ at: iso(Date.parse(k.added_at) + i * 60_000), actor: 'dev.asha', action: 'key.added', summary: `Key for ${k.endpoint} saved, ending ${k.last4}.`, refs: [k.id] })),
    { at: T('08:34'), actor: 'dev.asha', action: 'budget.changed', summary: 'Testing budget for December: $100, early stopping on.', refs: [] },
    { at: T('10:15'), actor: 'modelsure', action: 'bench.built', summary: `3 benchmarks (v1), ${s.benches.reduce((a, b) => a + b.case_count, 0)} test cases from requests kept in full.`, refs: s.benches.map((b) => b.id) },
    { at: T('10:20'), actor: 'modelsure', action: 'run.started', summary: `First run: ${CHOSEN.join(' and ')} on 3 benchmarks. Estimate about ${'$' + est.usd.toFixed(2)}.`, refs: s.runs.map((r) => r.id) },
    { at: s.runs.reduce((a, r) => (r.finished_at > a ? r.finished_at : a), ''), actor: 'modelsure', action: 'run.finished', summary: `${v.switch} switch, ${v.not_enough_evidence} not enough evidence, ${v.dont_switch} don't switch. Not checked by a person yet.`, refs: s.runs.map((r) => r.id) },
  ].sort((a, b) => a.at.localeCompare(b.at));
  scenario('onboarding', 'Onboarding: a new Cloud organisation reaches its first results', 'Halden Payments, Halden Group\'s payments team, signs up for ModelSure Cloud, connects its LiteLLM gateway and reaches first results the same morning: three workloads on gpt-5.4, two models compared, 150 test cases each, no reviews yet.', AS_OF, {
    org: orgObj, sources: [src], workloads, contenders: sc1.contenders, snapshots: [s], cases, activity,
    deployment, members: [member], capture, budget, live,
  });
  Object.assign(SCEN.onboarding, { onboarding, account });
  NS = '';
}

// ------------------------------------------------------------ plain prose (docs/12 §2.1) for every user-visible sentence
// Applied to the finished JSON, so no seed, hash or figure depends on the wording. Customer content (system prompts,
// messages, model answers) and code values (ids, enums, field names) are left as they are.
const PLAIN_TITLES = {
  'first-run': ['First run: one file, one workload, four models', 'A developer on the Halden One team imports an OpenAI-format JSONL export of support-ticket triage calls. ModelSure finds one workload, builds a 120-case benchmark and tests four models against gpt-4o-mini. Few test cases and no reviews yet, so the likely ranges are wide and the results are not checked by a person yet.'],
  'forced-migration': ['Forced migration: two OpenAI models retire on 2027-01-14', 'The product team calls gpt-4.1 and gpt-4o through the OpenAI SDK and LangChain. Both model versions retire on 2027-01-14, so "stay" is not an answer: each workload gets a ranked list and a best available option, with what breaks when no model is proven as good.'],
  'fleet-cost': ['Fleet cost: 24 chatbot workloads on a model that doubles in price, then retires', 'The customer-bot fleet runs on gemini-3.6-flash behind LiteLLM. Its price doubles on 2027-01-01 and it retires on 2027-01-28. The Watch tested four models on all 24 benchmarks; strict (regulated) workloads allow a drop of 2 points. Likely ranges are widened because 96 results were compared at once. This scenario drives the cost view.'],
  'agent-tools': ['Agent with tools: tested one step at a time, settled by 30 reviews', 'An internal procurement agent on Bedrock (Converse API, four tools). Each recorded step is tested again with the exact history, system prompt and tool schemas. Tool steps are checked automatically; final messages go to the AI judge. Before reviews the likely ranges are too wide to decide; 30 reviews narrow them. One model fails the tool arguments check and is a clear don\'t switch.'],
  'regression-caught': ['Regression caught: a cheap model drops a mandatory disclosure', 'loan-eligibility is a regulated banking workload (strict: allowed drop 2 points). On benchmark v2 gemma-4-27b-it is about 90% cheaper and close to your current model on average. Traffic moved toward Hinglish, the benchmark was refreshed to v3, and the rule check shows the model drops the mandatory rate disclosure in Hinglish replies: don\'t switch.'],
  'watch-release': ['Watch: a new model ships and the fleet is tested again automatically', 'gemini-3.7-flash is released. The fleet Watch adds it as a fifth model on all 24 benchmarks; every earlier result and every answer of your current model is reused from earlier tests, so only the new model is called. A Slack message and a pull-request comment report the result. Case text in this file covers the new model only.'],
  'live-capture': ['Live capture: two weeks of production traffic on ModelSure Cloud', 'The chat team connected the LiteLLM callback to ModelSure Cloud on 2026-11-20. Six benchmarks are built and kept matched to live traffic, sampling is set per workload, and test runs spend from a monthly testing budget with early stopping. A reviewer works through a loan-eligibility queue under review guidelines with double review, an editor corrects the benchmark for its next version, and an approver has recorded one decision. upi-failure has a proposed refresh; a new workload is waiting to be named.'],
};
const PLAIN_SNAPSHOT_LABELS = { 'First matrix': 'First results', 'Retirement matrix': 'Retirement results', 'Fleet matrix': 'Fleet results', 'Judge only (no labels)': 'Not checked by a person yet', 'After 30 human labels': 'After 30 reviews',
  'Bench v2 (as run on 24 Nov)': 'Benchmark v2 (as tested on 24 Nov)', 'Bench v3 (refreshed 2 Dec)': 'Benchmark v3 (refreshed 2 Dec)', 'Matrix after the December run': 'Results after the December run' };
const PLAIN_RX = [
  // whole phrases first
  [/Label incoming /g, 'Sort incoming '],
  [/Judge-only: add (\d+) labels to tighten intervals\./g, 'Not checked by a person yet: add $1 reviews to narrow the likely ranges.'],
  [/Judge only: /g, 'Not checked by a person yet: '],
  [/Intervals recomputed from cached cases \(no new calls\)/g, 'Likely ranges recomputed from test cases reused from earlier tests (no new calls)'],
  [/The judge preferred the contender in both orders\./g, 'The AI judge preferred this model in both orders.'],
  [/^Matches the baseline\.$/g, 'Same answer as your current model.'],
  [/^Identical labels\.$/g, 'Identical answers.'],
  [/Also gives the (which|how|where|what|the) /g, 'Also gives $1 '],
  [/The recorded baseline answer is incomplete: the contender also/g, 'Your current model\'s recorded answer is incomplete: the model also'],
  [/: baseline answer is wrong, for v3\./g, ': your current model\'s answer is wrong, for v3.'],
  [/Executed on a fixed snapshot, rows match the baseline/g, 'Run on a fixed copy of the data, rows match your current model\'s'],
  [/intent and handoff match the baseline and the reply is near-identical; otherwise judged/g, "intent and handoff match your current model's and the reply is near-identical; otherwise the AI judge compares them"],
  [/Replay is step-level: compounding errors across steps are not measured/g, 'Tested one step at a time: errors that build up across steps are not measured'],
  [/, step-level replay\./g, ', tested one step at a time.'],
  [/grouped by prompt fingerprint/g, 'grouped by system prompt'],
  [/prompt fingerprints/g, 'system prompts'],
  [/found by system-prompt fingerprint/g, 'found by system prompt'],
  [/New prompt fingerprint, proposed name ([\w-]+)\. Not yet named or benched\./g, 'New kind of request, proposed name $1. Not yet named or tested.'],
  [/all with full bodies/g, 'all kept in full'],
  [/bodies captured for (\d+)% of requests/g, '$1% of requests kept in full'],
  [/bodies kept for (\d+)% of records/g, '$1% of requests kept in full'],
  [/(\d+(?:\.\d+)?)% of bodies/g, '$1% of requests kept in full'],
  [/body sample rate/g, 'sampling rate'],
  [/Noise floor captured while the baselines can still be called\./g, 'Normal run-to-run variation measured while the current models can still be called.'],
  [/Noise floor re-captured on v3/g, 'Normal run-to-run variation measured again on v3'],
  [/Labels re-collected for v3 \((\d+)\); v2 labels stay with v2\./g, 'Reviews collected again for v3 ($1); v2 reviews stay with v2.'],
  [/rubric v1 now says/g, 'review guidelines v1 now say'],
  [/Rubric v1 for/g, 'Review guidelines v1 for'],
  [/Strata drift on ([\w-]+) \(JS divergence ([\d.]+)\)/g, 'Traffic changed on $1 (change in traffic mix $2)'],
  [/\(JS divergence ([\d.]+) bits(, threshold [\d.]+)?\)/g, '(change in traffic mix $1$2)'],
  [/^Traffic drift: /g, 'Traffic changed: '],
  [/ n=(\d+)\./g, ' on $1 reviewed twice.'],
  [/judge agreed with the human on/g, 'the AI judge agreed with the reviewer on'],
  [/including judge\./g, 'including the AI judge.'],
  [/(\d+) cells on (\d+) benches/g, '$1 results on $2 benchmarks'],
  [/(\d+) runs; (\d+) cells cached\. No cached cell changed verdict\./g, '$1 test runs; $2 results reused from earlier tests. No reused result changed its answer.'],
  [/(\d+) runs; (\d+) cells cached\. (\d+) cached cells changed verdict when the FDR adjustment widened to (\d+) cells\./g, '$1 test runs; $2 results reused from earlier tests. $3 reused results changed their answer when $4 results were compared at once.'],
  [/^Matrix ready: /g, 'Results ready: '],
  [/OpenAI retires four snapshots/g, 'OpenAI retires four model versions'],
  [/Eval budget/g, 'Testing budget'],
  [/\bcritical \(margin 2\)/g, 'strict (allowed drop 2)'],
  [/ marked critical \(margin 2\)/g, ' marked strict (allowed drop 2)'],
  [/, (\d+) on critical\)/g, ', $1 on strict workloads)'],
  [/margin (\d+) points/g, 'allowed drop $1 points'],
  [/ in (\d+) strata,/g, ' in $1 traffic types,'],
  [/superseded by v3/g, 'replaced by v3'],
  [/every column, baseline included,/g, 'every column, your current model included,'],
  // words
  [/\brecords\b/g, 'requests'],
  [/\bthe baseline's\b/g, "your current model's"], [/\bthe baselines\b/g, 'the current models'], [/\bthe baseline\b/g, 'your current model'], [/\ba baseline\b/g, 'a current model'], [/\bbaseline\b/g, 'current model'],
  [/\bcontender calls\b/g, 'model calls'], [/\bthe contender\b/g, 'the model'], [/\bcontenders\b/g, 'models'], [/\bcontender\b/g, 'model'],
  [/\bbenches\b/g, 'benchmarks'], [/\bbench\b/g, 'benchmark'],
  [/\b(\d+) A\/B\/tie labels\b/g, '$1 A/B/tie reviews'], [/\blabels\b/g, 'reviews'], [/\bLabels\b/g, 'Reviews'],
  [/(?<!AI )\bjudge\b/g, 'AI judge'], [/(?<!AI )\bJudge\b/g, 'AI judge'],
];
const plainProse = (t) => { let s = t; for (const [rx, to] of PLAIN_RX) s = s.replace(rx, to); return s; };
function plainScenarioProse(sc) {
  if (PLAIN_TITLES[sc.id]) [sc.title, sc.summary] = PLAIN_TITLES[sc.id];
  const P = (o, k) => { if (typeof o[k] === 'string') o[k] = plainProse(o[k]); };
  for (const s of sc.sources) for (const g of s.replay_gaps) P(g, 'issue');
  for (const w of sc.workloads) P(w, 'description');
  for (const b of sc.benches) for (const c of b.checks) P(c, 'description');
  for (const sn of sc.snapshots) {
    sn.label = PLAIN_SNAPSHOT_LABELS[sn.label] ?? plainProse(sn.label);
    const cp = sn.cost_projection; P(cp, 'basis'); P(cp.caching, 'note'); cp.notes = cp.notes.map(plainProse); for (const p of cp.plans) P(p, 'label'); for (const r of cp.reasoning) P(r, 'note');
  }
  for (const c of sc.cases) for (const o of Object.values(c.contenders)) P(o, 'reason');
  for (const a of sc.activity) P(a, 'summary');
  for (const d of sc.bench_diffs) { P(d, 'reason'); d.notes = d.notes.map(plainProse); }
  for (const e of sc.watch_events) P(e, 'detail');
  for (const c of sc.curation || []) P(c, 'note');
  for (const s of sc.sign_offs || []) P(s, 'note');
}
/** Simple Slack text for the retirement and price-change event (§3.5 "Retirement event" and "Price event"). */
function plainRetireSlack(sc, n) {
  const snap = sc.snapshots.at(-1), cp = snap.cost_projection, ev = sc.watch_events.find((e) => e.id === n.watch_event_id), mid = ev.model_ids[0], m = MODEL[mid];
  const day = n.sent_at, uses = sc.workloads.filter((w) => sc.contenders.find((c) => c.id === w.baseline_contender_id).model_id === mid);
  const proven = snap.rankings.filter((r) => r.clean_switch).length, closest = snap.rankings.length - proven;
  const sched = cp.scheduled.find((x) => x.model_id === mid), ratio = m.scheduled_price ? m.scheduled_price.input_price_per_m / m.input_price_per_m : null;
  const plan = cp.plans.find((p) => p.kind === 'cheapest_safe'), runs = snap.runs.filter((r) => ev.run_ids.includes(r.id));
  const tested = new Set(runs.map((r) => r.contender_id)).size;
  return [
    `${mid} retires on ${m.retires_on}, in ${dayDiff(day, m.retires_on)} days${sched ? `, and ${ratio === 2 ? 'doubles in price' : 'changes price'} on ${sched.effective_on}, in ${dayDiff(day, sched.effective_on)} days` : ''}. ${uses.length} workloads use it. ${proven} have a model proven as good; ${closest} have only a closest option.`,
    `ModelSure tested ${tested} models on your ${uses.length} workloads: ${money(runsSpend(runs))} on your keys.`,
    '',
    `Your bill is about ${money(cp.current_monthly_usd)} a month today${sched ? ` and ${money(sched.monthly_usd)} from ${sched.effective_on} if nothing moves` : ''}. Moving each workload to its cheapest model proven as good, or its closest option, brings it to about ${money(plan.monthly_usd)}.`,
    'Open in ModelSure · Show the numbers',
  ].join('\n');
}
/** Simple Slack text for a regression after a benchmark refresh (same pattern as §3.5). */
function plainRegressionSlack(sc, n) {
  const [before, after] = [sc.snapshots.at(-2), sc.snapshots.at(-1)], bOld = before.bench_states[0].bench_id, bNew = after.bench_states[0].bench_id;
  const bench = sc.benches.find((b) => b.id === bNew), w = bench.workload_id, cur = sc.workloads.find((x) => x.id === w).baseline_contender_id;
  const worse = after.runs.filter((r) => r.verdict === 'dont_switch' && before.runs.some((x) => x.contender_id === r.contender_id && x.verdict === 'switch'));
  const lines = [`${w}: your traffic changed, so ModelSure refreshed its benchmark from v${sc.benches.find((b) => b.id === bOld).version} to v${bench.version}.`];
  for (const r of worse) {
    const [id, k] = Object.entries(r.check_breakdown.rule_failures).sort((a, b) => b[1] - a[1])[0], ck = bench.checks.find((c) => c.id === id);
    const hs = r.by_stratum.filter((s) => s.failures > 0).sort((a, b) => b.failures - a.failures)[0];
    lines.push(`${r.contender_id} is now worse than your current model (${cur}): it breaks ${ck.plain_name} in ${k} of ${r.n.toLocaleString('en-US')} test cases, most of them in ${hs.stratum === 'hinglish' ? 'Hinglish' : hs.stratum} messages. On v${sc.benches.find((b) => b.id === bOld).version} it was as good as your current model.`);
    lines.push(`Don't move ${w} to ${r.contender_id}.`);
  }
  lines.push('Open in ModelSure · Show the numbers');
  return lines.join('\n');
}

// ------------------------------------------------------------ v3 on every scenario
for (const sc of Object.values(SCEN)) for (const b of sc.benches) for (const c of b.checks) Object.assign(c, plainNames(c));
SCEN['live-capture'].dashboard = dashboardOf(SCEN['live-capture'], { series: dashboardSeries(SCEN['live-capture'], { 'loan-eligibility': { at: '2026-11-28T10:00:00Z', from: 0.05 } }) });
for (const id of ['first-run', 'forced-migration', 'fleet-cost', 'agent-tools', 'regression-caught', 'watch-release']) SCEN[id].dashboard = dashboardOf(SCEN[id]);
{ // onboarding: the missing Anthropic key is the one thing that needs the new admin
  const sc = SCEN.onboarding, add = sc.onboarding.suggestions.filter((x) => !x.provider_key_present);
  sc.dashboard = dashboardOf(sc, { extraNeeds: add.map((x) => ({ id: `ny-key-${x.model_id}`, kind: 'add_key', model_id: x.model_id, ref: MODEL[x.model_id].provider, at: '2026-12-04T08:25:00Z' })) });
}
{ // every notification in the Simple form; the earlier text moves to text_detail (shared objects are rewritten once)
  const done = new Set();
  const simple = (n, sc) => {
    if (done.has(n)) return; done.add(n);
    const ev = sc.watch_events.find((e) => e.id === n.watch_event_id);
    const text = ev?.kind === 'released' ? (n.channel === 'slack' ? plainReleaseSlack(sc, ev) : plainReleasePr(sc, ev)) : ev?.kind === 'retiring' ? plainRetireSlack(sc, n) : plainRegressionSlack(sc, n);
    n.text_detail = n.text; n.text = text;
  };
  for (const id of ['fleet-cost', 'regression-caught', 'watch-release']) for (const n of SCEN[id].notifications) simple(n, SCEN[id]);
  for (const sc of Object.values(SCEN)) for (const n of sc.notifications) if (!done.has(n)) throw new Error(`notification ${n.id} has no Simple form`);
}
for (const sc of Object.values(SCEN)) plainScenarioProse(sc);

// ============================================================ v4: speed, rate limits, cost hints, capture cap, verification (docs/13 §3.3, §6.1)
// Additive only: reads the finished scenarios and adds optional fields; no existing figure is recomputed.
const V4_NS = { 'live-capture': 'lc:', onboarding: 'ob:' };
const round10 = (x) => Math.round(x / 10) * 10;
/** Speed limits (docs/13 §3.1), by workload id, wherever the workload appears. */
const SPEED_LIMITS = { 'upi-failure': { total: 900 }, 'emi-query': { ttft: 700 } };
const NOT_INTERACTIVE = new Set(['ticket-summary', 'contract-extraction', 'chargeback-summary']);
/** Illustrative pay-as-you-go tokens-per-minute limits by model; self-hosted endpoints have none. */
const TPM_LIMIT = { 'gemini-3.6-flash': 4_000_000, 'gemini-3.5-flash-lite': 4_000_000, 'gemini-3.7-flash': 2_000_000, 'gemini-3.6-pro': 2_000_000,
  'gpt-4.1-2025-04-14': 2_000_000, 'gpt-4o-2024-11-20': 2_000_000, 'gpt-4o-mini-2024-07-18': 10_000_000, 'gpt-4.1-mini-2025-04-14': 10_000_000,
  'gpt-5.4': 2_000_000, 'gpt-5.4-mini': 10_000_000, 'claude-sonnet-5-5': 800_000, 'claude-haiku-5-5': 1_000_000, 'qwen3.5-32b-instruct': null, 'gemma-4-27b-it': null };
/** Per-endpoint overrides: the product team's Gemini API key is on a low usage tier; Bedrock in ap-south-1 has a low default quota. */
const CONTENDER_TPM = { 'gemini-3.5-flash-lite@gemini': 100_000, 'claude-haiku-5-5@bedrock': 150_000 };
const PEAK_FACTOR = 3;   // peak minute ÷ average minute
const CLOUD_COMMITS = { 'agent-tools': ['aws_edp'], 'fleet-cost': ['gcp_cud'], 'regression-caught': ['gcp_cud'], 'watch-release': ['gcp_cud'], 'live-capture': ['gcp_cud'] };
const ORG_V4 = { 'live-capture': { region: 'eu', sign_in_methods: ['google', 'email_link'], plan_tier: 'team' },
  onboarding: { region: 'us', sign_in_methods: ['email_link', 'github'], plan_tier: 'free' } };
const FAMILY = { id: 'card-servicing-chat', name: 'Card servicing chat in English and Hinglish', workload_ids: ['card-dispute', 'card-block'] };
const fmtMs = (ms) => (Math.abs(ms) >= 1000 ? `${(Math.abs(ms) / 1000).toFixed(1)} s` : `${Math.abs(ms)} ms`);
const ttftOf = (key, cid) => {
  const m = MODEL[CONTENDERS[cid].model_id], r = rngFor('v4:ttft:' + key), p50 = round10(m._ttft * (0.92 + 0.16 * r()));
  return { p50, p95: round10(p50 * ((m.provider === 'anthropic' ? 2.0 : 1.6) + 0.1 * r())) };
};
for (const sc of Object.values(SCEN)) {
  NS = V4_NS[sc.id] || '';
  const benchOf = (id) => { if (!BENCH_CACHE[NS + id]) throw new Error(`v4: bench ${NS}${id} not built`); return BENCH_CACHE[NS + id]; };
  const wl = Object.fromEntries(sc.workloads.map((w) => [w.id, w]));
  const streams = (w) => w.task_type === 'chat' || w.task_type === 'generation';
  const baseLat = {};   // per bench: the current model's latency
  for (const b of sc.benches) {
    const w = wl[b.workload_id], lat = benchOf(b.id).base.map((x) => x.latency_ms);
    baseLat[b.id] = { ttft_p95_ms: w && streams(w) ? ttftOf(`${NS}${b.id}|base`, b.baseline_contender_id).p95 : null, total_p95_ms: pct(lat, 0.95) };
  }
  for (const w of sc.workloads) {
    const sl = SPEED_LIMITS[w.id];
    Object.assign(w, { latency_slo_ttft_ms: sl?.ttft ?? null, latency_slo_total_ms: sl?.total ?? null, interactive: !NOT_INTERACTIVE.has(w.id), streaming: streams(w),
      calibration_family: FAMILY.workload_ids.includes(w.id) && sc.id === 'live-capture' ? FAMILY.id : null, baseline_latency: baseLat[w.current_bench_id] });
  }
  for (const s of sc.snapshots) for (const r of s.runs) {
    const b = sc.benches.find((x) => x.id === r.bench_id), w = wl[b.workload_id], bl = baseLat[b.id], m = MODEL[CONTENDERS[r.contender_id].model_id];
    const st = streams(w), t = st ? ttftOf(`${NS}${r.bench_id}|${r.contender_id}`, r.contender_id) : null;
    const exceeds = (w.latency_slo_ttft_ms != null && t != null && t.p95 > w.latency_slo_ttft_ms) || (w.latency_slo_total_ms != null && r.latency_ms.p95 > w.latency_slo_total_ms);
    r.latency = { ttft_p50_ms: t?.p50 ?? null, ttft_p95_ms: t?.p95 ?? null, total_p50_ms: r.latency_ms.p50, total_p95_ms: r.latency_ms.p95,
      tps_p50: st ? Math.round(m._tps * (0.9 + 0.2 * rngFor(`v4:tps:${NS}${r.bench_id}|${r.contender_id}`)())) : null,
      delta_ttft_p95_ms: t ? t.p95 - bl.ttft_p95_ms : null, delta_total_p95_ms: r.latency_ms.p95 - bl.total_p95_ms, exceeds_slo: exceeds };
    const perReq = (r.tokens.input_total + r.tokens.output_total + r.tokens.reasoning_total) / r.n, peak = Math.round(w.monthly_volume / 30 / 1440 * PEAK_FACTOR * perReq / 1000) * 1000;
    const lim = CONTENDERS[r.contender_id].provider === 'self_hosted' ? null : CONTENDER_TPM[r.contender_id] ?? TPM_LIMIT[m.id];
    if (lim === undefined) throw new Error(`v4: no tokens-per-minute limit for ${r.contender_id}`);
    r.quota_check = { peak_tpm: peak, endpoint_tpm_limit: lim, status: lim == null ? 'ok' : peak > lim ? 'exceeds' : peak > 0.7 * lim ? 'tight' : 'ok' };
    const base = benchOf(r.bench_id).base.slice(0, r.n).reduce((a, x) => a + x.output, 0);
    r.token_ratio_vs_baseline = round(r.tokens.output_total / base, 2);
    r.judge_tier = 'third_family';   // every demo judge is a closed model from a third provider the org already reaches
  }
  if (sc.capture && !sc.live) Object.assign(sc.capture, { max_bodies_per_workload_per_day: 200, edge_sampling: true, max_body_bytes: 262_144 });
  if (ORG_V4[sc.id]) { Object.assign(sc.org, ORG_V4[sc.id]); if (sc.deployment?.mode === 'cloud') sc.deployment.region = ORG_V4[sc.id].region; }
  else sc.org.plan_tier = 'free';   // self-hosted community licence
}
// cost hints (docs/13 §4), cloud commitments, the calibration family, post-switch checks
const CACHE_READ = { google: 0.25, openai: 0.5, anthropic: 0.1 };   // cache read price ÷ input price
const listOf = (a) => (a.length < 3 ? a.join(' and ') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`);
for (const sc of Object.values(SCEN)) {
  NS = V4_NS[sc.id] || '';
  for (const s of sc.snapshots) {
    const cp = s.cost_projection, hints = [];
    const byW = (id) => cp.by_workload.find((b) => b.workload_id === id);
    const share = cp.caching.system_prompt_share_of_input_pct;
    if (share >= 70) {
      let usd = 0;
      for (const b of cp.by_workload) {
        const w = sc.workloads.find((x) => x.id === b.workload_id), bench = sc.benches.find((x) => x.id === w.current_bench_id), c = CONTENDERS[w.baseline_contender_id];
        const t = bench.baseline_tokens, inUsd = t.input_total * c.input_price_per_m, outUsd = (t.output_total + t.reasoning_total) * c.output_price_per_m;
        usd += b.baseline_monthly_usd * (inUsd / (inUsd + outUsd)) * (share / 100) * 0.9 * (1 - CACHE_READ[MODEL[c.model_id].provider]);
      }
      usd = round10(usd);
      hints.push({ kind: 'prompt_caching', workload_ids: cp.by_workload.map((b) => b.workload_id), estimated_monthly_saving_usd: usd,
        summary: `System prompts are ${Math.round(share)}% of what you send. Turning on prompt caching for the models you use today saves about ${money(usd)} a month, before any switch.` });
    }
    const batch = sc.workloads.filter((w) => w.interactive === false && byW(w.id));
    if (batch.length) {
      const usd = round10(batch.reduce((a, w) => a + byW(w.id).baseline_monthly_usd * 0.5, 0)), k = batch.length;
      hints.push({ kind: 'batch_api', workload_ids: batch.map((w) => w.id), estimated_monthly_saving_usd: usd,
        summary: `${k === 1 ? `${batch[0].id} doesn't` : `${k} workloads (${listOf(batch.map((w) => w.id))}) don't`} need an instant answer. Sending ${k === 1 ? 'it' : 'them'} through your provider's batch option costs about half, saving about ${money(usd)} a month without changing models.` });
    }
    // the largest token count difference on a workload with at least 25% Hinglish (live-capture only; measured, not boosted)
    const hiShare = (r) => (r.by_stratum.find((x) => x.stratum === 'hinglish')?.n || 0) / r.n;
    const tt = sc.id === 'live-capture' ? [...s.runs].filter((r) => hiShare(r) >= 0.25).sort((a, b) => b.token_ratio_vs_baseline - a.token_ratio_vs_baseline).slice(0, 1) : [];
    for (const r of tt) {
      const w = sc.benches.find((b) => b.id === r.bench_id).workload_id;
      hints.push({ kind: 'tokenizer_tax', workload_ids: [w], estimated_monthly_saving_usd: null,
        summary: `Token count difference: ${r.contender_id} uses ${r.token_ratio_vs_baseline.toFixed(1)}× as many tokens as your current model to answer the same ${w} requests. It is still ${costWords(r.cost_delta_pct)} at list price, but by less than the price list suggests.` });
    }
    if (sc.id === 'agent-tools') {
      const w = sc.workloads[0], usd = round10(w.monthly_cost_usd * 0.28);
      hints.push({ kind: 'ptu_underutilized', workload_ids: [w.id], estimated_monthly_saving_usd: usd,
        summary: `Your reserved capacity for ${CONTENDERS[w.baseline_contender_id].model_id} on Bedrock is used 31% of the time on average. Reserving only your steady traffic and paying per request for peaks saves about ${money(usd)} a month.` });
    }
    cp.cloud_commits = CLOUD_COMMITS[sc.id] || ['none'];
    cp.optimizations = hints;
  }
}
{ // live-capture: one calibration family, and the first post-switch checks on a 10% move of the recorded decision
  const sc = SCEN['live-capture'], snap = sc.snapshots.at(-1);
  const direct = (id) => snap.bench_states.find((b) => b.bench_id === sc.workloads.find((w) => w.id === id).current_bench_id).label_count;
  sc.calibration_families = [{ ...FAMILY, by_workload: FAMILY.workload_ids.map((id) => ({ workload_id: id, direct_reviews: direct(id),
    pooled_reviews: FAMILY.workload_ids.filter((x) => x !== id).reduce((a, x) => a + direct(x), 0) })) }];
  const so = sc.sign_offs[0], at = '2026-12-04T06:00:00Z';
  const failPct = (r) => round(100 * (Object.values(r.check_breakdown.failed_checks).reduce((a, b) => a + b, 0) + Object.values(r.check_breakdown.rule_failures).reduce((a, b) => a + b, 0)) / r.n, 1);
  const OUTCOME = { 'upi-failure': 'verified', 'emi-query': 'prediction_missed' };
  for (const mv of so.moves) {
    const r = snap.runs.find((x) => x.id === mv.run_id), status = OUTCOME[mv.workload_id] || 'pending', from = CONTENDERS[mv.from_contender_id].model_id;
    const lead = `First check, 2 days after 10% of ${mv.workload_id} traffic moved to ${mv.to_contender_id}`, d = r.latency.delta_total_p95_ms;
    const speed = `${fmtMs(d)} ${d < 0 ? 'faster' : 'slower'}`;
    mv.verification = status === 'pending'
      ? { status, checked_at: null, summary: `No ${mv.workload_id} traffic has moved to ${mv.to_contender_id} yet. ModelSure checks live results 3 and 7 days after it moves.` }
      : status === 'verified'
        ? { status, checked_at: at, summary: `${lead}: failed checks (${failPct(r)}%), speed (${speed} on the slowest 5%) and cost (${costWords(r.cost_delta_pct)}) match the test.` }
        : { status, checked_at: at, summary: `${lead}: ${Math.max(2, round(failPct(r) * 4, 1))}% of live requests fail a check, against ${failPct(r)}% in the test. Speed and cost match. Keep the rest of ${mv.workload_id} on ${from} until someone looks at the failed requests.` };
  }
  const k = (st) => so.moves.filter((m) => m.verification.status === st).length;
  so.verification = { status: k('prediction_missed') ? 'prediction_missed' : k('pending') === so.moves.length ? 'pending' : 'verified', checked_at: at,
    summary: `${k('verified')} of ${so.moves.length} moves ${k('verified') === 1 ? 'matches' : 'match'} the test, ${k('prediction_missed')} ${k('prediction_missed') === 1 ? 'does' : 'do'} not, and ${k('pending')} ${k('pending') === 1 ? 'is' : 'are'} not live yet.` };
}
NS = '';

// ============================================================ write
fs.mkdirSync(OUT, { recursive: true });
const ORDER = ['first-run', 'forced-migration', 'fleet-cost', 'agent-tools', 'regression-caught', 'watch-release', 'live-capture', 'onboarding'];
for (const id of ORDER) fs.writeFileSync(path.join(OUT, `${id}.json`), JSON.stringify(SCEN[id]));
fs.writeFileSync(path.join(OUT, 'models.json'), JSON.stringify({ as_of: '2026-12-04', catalogue_checked_on: CATALOGUE.checked_on,
  models: MODELS.map(({ _tok, _tps, _ttft, ...m }) => withCatalogue(m)), catalogue: CATALOGUE.models, retirements: CATALOGUE.retirements }));
for (const f of fs.readdirSync(OUT)) console.log(`${f.padEnd(26)} ${(fs.statSync(path.join(OUT, f)).size / 1024).toFixed(0).padStart(6)} KB`);
for (const id of ORDER) for (const s of SCEN[id].snapshots) console.log(`${id.padEnd(18)} ${s.id.padEnd(8)} ${JSON.stringify(counts(s.runs))} level=${s.fdr.ci_level}`);

if (process.argv.includes('--check')) {
  const { check } = await import('./check.mjs');
  process.exit(check(OUT) ? 0 : 1);
}
