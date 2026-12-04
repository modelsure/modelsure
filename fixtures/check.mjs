// Validates fixtures/data against the rules in types.ts, using only the JSON on disk.
// Run through: node fixtures/generate.mjs --check
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SCORE = { '0': 0, '+': 1, '-': -1, '=': 0, x: -1, r: -1 };
const JUDGED = new Set(['+', '-', '=']);
const PRIOR_VAR_OVER_K = 1.0 / 10;
function erf(x) { const s = Math.sign(x); x = Math.abs(x); const t = 1 / (1 + 0.3275911 * x); return s * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x)); }
const Phi = (x) => 0.5 * (1 + erf(x / Math.SQRT2));
function invPhi(p) { let lo = -10, hi = 10; for (let i = 0; i < 200; i++) { const m = (lo + hi) / 2; if (Phi(m) < p) lo = m; else hi = m; } return (lo + hi) / 2; }

// The plan's home-page example (docs/01-product-plan.md §3), checked against the verdict rule.
const VERDICT = (lo, hi, m) => (lo >= -m ? 'switch' : hi < -m ? 'dont_switch' : 'not_enough_evidence');
const HOME = [[-1.3, 0.5, 'switch'], [-0.6, 1.0, 'switch'], [-4.6, -1.6, 'dont_switch'], [-3.8, 2.0, 'not_enough_evidence']];
export function homeExample() {
  const holds = (m) => HOME.every(([lo, hi, v]) => VERDICT(lo, hi, m) === v);
  const ms = []; for (let m = 0.1; m <= 6; m = Math.round((m + 0.1) * 10) / 10) if (holds(m)) ms.push(m);
  return { at5: HOME.map(([lo, hi]) => VERDICT(lo, hi, 5)), at2: HOME.map(([lo, hi]) => VERDICT(lo, hi, 2)), holdsFor: ms.length ? [ms[0], ms.at(-1)] : null };
}

export function check(dir) {
  const errors = [], err = (m) => { if (errors.length < 50) errors.push(m); else if (errors.length === 50) errors.push('…more'); };
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  let total = 0; const data = {};
  for (const f of files) { const buf = fs.readFileSync(path.join(dir, f)); total += buf.length; try { data[f] = JSON.parse(buf); } catch (e) { err(`${f}: does not parse (${e.message})`); } }
  if (total > 4_000_000) err(`total size ${total} bytes > 4,000,000`);
  for (const f of ['first-run', 'forced-migration', 'fleet-cost', 'agent-tools', 'regression-caught', 'watch-release', 'live-capture', 'onboarding', 'models']) if (!data[`${f}.json`]) err(`${f}.json missing`);
  const plainById = new Map();
  const models = Object.fromEntries((data['models.json']?.models || []).map((m) => [m.id, m]));
  let nRuns = 0, nCases = 0, nV2 = 0, nV3 = 0;

  for (const [f, sc] of Object.entries(data)) {
    if (f === 'models.json') continue;
    const where = (s) => `${f}: ${s}`;
    const contenders = Object.fromEntries(sc.contenders.map((c) => [c.id, c]));
    const benches = Object.fromEntries(sc.benches.map((b) => [b.id, b]));
    const caseById = Object.fromEntries(sc.cases.map((c) => [c.id, c]));
    const runIds = new Set(), stopped = [];
    for (const c of Object.values(contenders)) {
      const m = models[c.model_id];
      if (!m) err(where(`contender ${c.id}: unknown model ${c.model_id}`));
      else if (m.input_price_per_m !== c.input_price_per_m || m.output_price_per_m !== c.output_price_per_m || m.price_source !== c.price_source) err(where(`contender ${c.id}: price differs from models.json`));
    }
    const caseRef = (id, ctx) => { const [bid, ix] = id.split(':c'); const b = benches[bid]; if (!b || !(+ix >= 1 && +ix <= b.case_count)) err(where(`${ctx}: case ${id} does not exist`)); };
    for (const b of sc.benches) {
      for (const l of b.labels) caseRef(l.case_id, `label on ${b.id}`);
      if (!contenders[b.baseline_contender_id]) err(where(`bench ${b.id}: unknown baseline`));
      if (b.strata.reduce((a, s) => a + s.cases, 0) !== b.case_count) err(where(`bench ${b.id}: strata do not sum to case_count`));
      const nf = b.noise_floor, ne = est(nf.outcomes, 0, 0), z = invPhi(0.975);
      if (nf.outcomes.length !== nf.cases || Math.abs(100 * ne.est - nf.diff_pts) > 0.006 || Math.abs(100 * (ne.est - z * ne.se) - nf.ci95_low) > 0.006) err(where(`bench ${b.id}: noise floor does not match its outcomes`));
      const bp = contenders[b.baseline_contender_id];
      const bc = (b.baseline_tokens.input_total * bp.input_price_per_m + b.baseline_tokens.output_total * bp.output_price_per_m) / 1e6 / b.case_count;
      if (Math.abs(bc - b.baseline_cost_per_case_usd) > 1e-8) err(where(`bench ${b.id}: baseline cost per case`));
    }
    for (const snap of sc.snapshots) {
      const W = (s) => where(`${snap.id}: ${s}`);
      const cal = {};
      for (const st of snap.bench_states) {
        const b = benches[st.bench_id]; if (!b) { err(W(`unknown bench ${st.bench_id}`)); continue; }
        const labels = b.labels.filter((l) => !l.second_review && Date.parse(l.labelled_at) <= Date.parse(snap.as_of));  // second reviews: agreement only
        if (labels.length !== st.label_count) err(W(`${b.id}: label_count ${st.label_count} but ${labels.length} labels before as_of`));
        const v = { contender: 1, baseline: -1, tie: 0 }, rect = labels.map((l) => v[l.human] - v[l.judge]), k = rect.length;
        const m = k ? rect.reduce((a, x) => a + x, 0) / k : 0, vk = k ? rect.reduce((a, x) => a + (x - m) ** 2, 0) / (k - 1) / k : PRIOR_VAR_OVER_K;
        if (Math.abs(m - st.calibration.rectifier_mean) > 1e-6 || Math.abs(vk - st.calibration.rectifier_var_over_k) > 1e-6 || st.calibration.mode !== (k ? 'calibrated' : 'judge_only')) err(W(`${b.id}: calibration does not match labels`));
        cal[b.id] = { m, vk };
      }
      // FDR level
      const ests = snap.runs.map((r) => est(r.outcomes, cal[r.bench_id]?.m ?? 0, cal[r.bench_id]?.vk ?? 0));
      const ps = snap.runs.map((r, i) => 1 - Phi((ests[i].est + r.margin_pts / 100) / ests[i].se));
      const sorted = [...ps].sort((a, b) => a - b), M = ps.length; let R = 0; sorted.forEach((p, i) => { if (p <= ((i + 1) * snap.fdr.q / 2) / M) R = i + 1; });
      const level = 1 - (Math.max(R, 1) * snap.fdr.q) / M, cut = (R * snap.fdr.q / 2) / M;
      if ((Math.abs(level - snap.fdr.ci_level) > 1e-6 || R !== snap.fdr.non_inferior_at_q || M !== snap.fdr.cells)) err(W(`FDR level ${snap.fdr.ci_level} ≠ recomputed ${level}`));
      snap.runs.forEach((r, i) => {
        nRuns++; runIds.add(r.id);
        const b = benches[r.bench_id], c = contenders[r.contender_id], bp = contenders[b?.baseline_contender_id];
        if (!b || !c) { err(W(`${r.id}: unknown bench or contender`)); return; }
        if (r.outcomes.length !== r.n || r.n > b.case_count) err(W(`${r.id}: outcomes length`));
        if (r.n < b.case_count) {  // early stop: the first checkpoint where the Bonferroni-level interval was decisive
          const zb = invPhi(1 - snap.fdr.q / 2 / M), m = r.margin_pts / 100, full = b.case_count;
          const at = [3, 4, 5, 6, 7, 8, 9].map((j) => Math.round((full * j) / 10)).find((k) => { const e = est(r.outcomes.length >= k ? r.outcomes.slice(0, k) : '', cal[r.bench_id]?.m ?? 0, cal[r.bench_id]?.vk ?? 0); return k <= r.n && (e.est - zb * e.se >= -m || e.est + zb * e.se < -m); });
          if (at !== r.n || r.verdict === 'not_enough_evidence') err(W(`${r.id}: stopped at ${r.n} but the stopping rule gives ${at}`));
          stopped.push({ r, full });
        }
        if (r.margin_pts !== b.margin_pts) err(W(`${r.id}: margin differs from bench`));
        const e = ests[i], z = invPhi(1 - (1 - r.ci_level) / 2), lo = e.est - z * e.se, hi = e.est + z * e.se, m = r.margin_pts / 100;
        if (Math.abs(100 * e.est - r.quality_diff_pts) > 0.006 || Math.abs(100 * lo - r.ci_low) > 0.006 || Math.abs(100 * hi - r.ci_high) > 0.006) err(W(`${r.id}: interval ${r.ci_low}..${r.ci_high} ≠ recomputed ${(100 * lo).toFixed(3)}..${(100 * hi).toFixed(3)}`));
        const z95 = invPhi(0.975);
        if (Math.abs(100 * (e.est - z95 * e.se) - r.ci95_low) > 0.006) err(W(`${r.id}: ci95`));
        const v = lo >= -m ? 'switch' : hi < -m ? 'dont_switch' : 'not_enough_evidence';
        const vr = r.ci_low >= -r.margin_pts ? 'switch' : r.ci_high < -r.margin_pts ? 'dont_switch' : 'not_enough_evidence';
        if (v !== r.verdict || vr !== r.verdict) err(W(`${r.id}: verdict ${r.verdict} but interval says ${v}`));
        if ((r.verdict === 'switch') !== (R > 0 && ps[i] <= cut + 1e-12)) err(W(`${r.id}: switch must coincide with BH non-inferiority (p=${ps[i].toFixed(5)}, cut=${cut.toFixed(5)})`));
        if (Math.abs(r.ci_level - snap.fdr.ci_level) > 1e-6) err(W(`${r.id}: ci_level differs from snapshot`));
        // check breakdown matches outcomes
        const cnt = (ch) => [...r.outcomes].filter((x) => x === ch).length, cb = r.check_breakdown;
        const sum = (o) => Object.values(o).reduce((a, x) => a + x, 0);
        if (cb.agree !== cnt('0') || cb.judged_better !== cnt('+') || cb.judged_worse !== cnt('-') || cb.judged_tie !== cnt('=') || sum(cb.failed_checks) !== cnt('x') || sum(cb.rule_failures) !== cnt('r')) err(W(`${r.id}: check breakdown does not match outcomes`));
        for (const k of [...Object.keys(cb.failed_checks), ...Object.keys(cb.rule_failures)]) if (!b.checks.some((x) => x.id === k)) err(W(`${r.id}: unknown check ${k}`));
        if (r.judge.judged_cases !== cnt('+') + cnt('-') + cnt('=')) err(W(`${r.id}: judged cases`));
        // cost: tokens × prices
        const cc = (r.tokens.input_total * c.input_price_per_m + (r.tokens.output_total + r.tokens.reasoning_total) * c.output_price_per_m) / 1e6;
        const bc0 = (b.baseline_tokens.input_total * bp.input_price_per_m + (b.baseline_tokens.output_total + b.baseline_tokens.reasoning_total) * bp.output_price_per_m) / 1e6;
        const bc = (bc0 * r.n) / b.case_count;  // per case, so an early-stopped run compares like with like
        if (Math.abs(100 * (cc / bc - 1) - r.cost_delta_pct) > 0.006) err(W(`${r.id}: cost_delta_pct ${r.cost_delta_pct} ≠ ${(100 * (cc / bc - 1)).toFixed(3)}`));
        if (Math.abs(cc / r.n - r.cost_per_case_usd) > 1e-8) err(W(`${r.id}: cost_per_case`));
        const jm = models[r.judge.model_id], jc = (r.judge.input_tokens * jm.input_price_per_m + r.judge.output_tokens * jm.output_price_per_m) / 1e6;
        if (Math.abs(cc + jc - r.run_cost_usd) > 1e-4) err(W(`${r.id}: run_cost ≠ contender + judge`));
        if ([models[c.model_id].provider, models[bp.model_id].provider].includes(jm.provider)) err(W(`${r.id}: judge shares a family with baseline or contender`));
      });
      for (const rk of snap.rankings) for (const x of rk.ranked) if (!snap.runs.some((r) => r.contender_id === x.contender_id && benches[r.bench_id].workload_id === rk.workload_id)) err(W(`ranking ${rk.workload_id}: ${x.contender_id} has no run`));
      for (const rk of snap.rankings) for (const wb of rk.what_breaks) for (const id of wb.example_case_ids) if (!caseById[id]) err(W(`ranking example ${id} missing`));
      const cp = snap.cost_projection;
      const wl = Object.fromEntries(sc.workloads.map((w) => [w.id, w]));
      const runFor = (wid, cid) => snap.runs.find((r) => r.contender_id === cid && benches[r.bench_id].workload_id === wid);
      if (!cp.plans.some((p) => p.kind === 'cheapest_safe')) err(W('no cheapest_safe plan'));
      for (const p of cp.plans) {
        if (p.kind !== 'cheapest_safe' && p.kind !== 'what_if') err(W(`plan ${p.id}: must be cheapest_safe or a labelled what_if`));
        const bad = p.workloads_moved.filter((wid) => { const bw = cp.by_workload.find((x) => x.workload_id === wid); const cid = p.contender_id || bw.recommended_contender_id; return runFor(wid, cid)?.verdict !== 'switch'; });
        if (p.kind === 'what_if') { if (bad.length !== p.workloads_not_switch || !/what-if/i.test(p.label)) err(W(`what-if plan ${p.id}: not-switch count ${p.workloads_not_switch} ≠ ${bad.length} or label lacks "What-if"`)); continue; }
        for (const wid of bad) {
          const rk = snap.rankings.find((x) => x.workload_id === wid), bw = cp.by_workload.find((x) => x.workload_id === wid);
          const ok = wl[wid]?.baseline_retires_on && !rk.clean_switch && p.best_available.includes(wid) && bw.recommended_is_best_available && bw.recommended_contender_id === rk.best_contender_id;
          if (!ok) err(W(`plan ${p.id}: moves ${wid} to a contender that is not a switch`));
        }
        if (p.best_available.length !== p.workloads_not_switch) err(W(`plan ${p.id}: best_available count`));
      }
      for (const p of cp.plans) {
        const sumW = cp.by_workload.reduce((a, w) => a + (p.contender_id ? (w.per_contender_monthly_usd[p.contender_id] ?? w.baseline_monthly_usd) : (w.recommended_contender_id ? w.per_contender_monthly_usd[w.recommended_contender_id] : w.baseline_monthly_usd)), 0);
        if (Math.abs(sumW - p.monthly_usd) > 0.05 * cp.by_workload.length + 0.01) err(W(`plan ${p.id}: ${p.monthly_usd} ≠ sum of workloads ${sumW.toFixed(2)}`));
        if (Math.abs(cp.current_monthly_usd - p.monthly_usd - p.savings_usd) > 0.02) err(W(`plan ${p.id}: savings`));
        if (!(p.savings_low_usd <= p.savings_usd && p.savings_usd <= p.savings_high_usd)) err(W(`plan ${p.id}: savings range`));
      }
    }
    for (const w of sc.workloads) {
      const b = benches[w.current_bench_id]; if (!b) { err(where(`workload ${w.id}: missing bench`)); continue; }
      if (Math.abs(w.monthly_volume * b.baseline_cost_per_case_usd - w.monthly_cost_usd) > 0.006) err(where(`workload ${w.id}: monthly cost ≠ volume × baseline cost per case`));
      if (!sc.sources.some((s) => s.id === w.source_id)) err(where(`workload ${w.id}: unknown source`));
    }
    for (const s of sc.sources) for (const g of s.replay_gaps) for (const wid of g.workload_ids) if (!sc.workloads.some((w) => w.id === wid)) err(where(`source ${s.id}: replay gap cites unknown workload ${wid}`));
    for (const w of sc.watches) for (const bid of w.scope_bench_ids) if (!benches[bid]) err(where(`watch ${w.id}: unknown bench ${bid}`));
    for (const n of sc.notifications) if (/for 5 days/.test(n.text)) err(where(`notification ${n.id}: monitoring window must be 7 days`));
    const lastRuns = sc.snapshots.at(-1).runs;
    for (const c of sc.cases) {
      nCases++;
      caseRef(c.id, 'case');
      for (const [cid, o] of Object.entries(c.contenders)) {
        const run = sc.snapshots.flatMap((s) => s.runs).find((r) => r.bench_id === c.bench_id && r.contender_id === cid);
        if (!run) { err(where(`case ${c.id}: no run for ${cid}`)); continue; }
        const name = { '0': 'agree', '+': 'better', '-': 'worse', '=': 'tie', x: 'check_fail', r: 'rule_fail' }[run.outcomes[c.index]];
        if (name !== o.outcome) err(where(`case ${c.id}/${cid}: outcome ${o.outcome} ≠ run outcomes ${name}`));
        if (!o.reason || /\n/.test(o.reason)) err(where(`case ${c.id}/${cid}: reason must be one line`));
      }
      if (c.human_label) caseRef(c.human_label.case_id, 'human label');
    }
    if (!lastRuns.length) err(where('no runs'));
    for (const ev of sc.watch_events) { for (const id of ev.run_ids) if (!runIds.has(id)) err(where(`event ${ev.id}: run ${id} missing`)); for (const n of ev.notification_ids) if (!sc.notifications.some((x) => x.id === n)) err(where(`event ${ev.id}: notification ${n} missing`)); }
    const v2 = checkV2(sc, where, err, { benches, contenders, caseRef, runIds, stopped, models });
    for (const a of sc.activity) for (const ref of a.refs) {
      const known = runIds.has(ref) || benches[ref] || sc.workloads.some((w) => w.id === ref) || sc.sources.some((s) => s.id === ref) || sc.watch_events.some((e) => e.id === ref) || sc.notifications.some((n) => n.id === ref) || sc.watches.some((w) => w.id === ref) || v2.refs.has(ref);
      if (!known) err(where(`activity ref ${ref} unknown`));
    }
    nV2 += v2.n;
    const parts = [checkV3(sc, where, models)];
    if (sc.id === 'watch-release') parts.push(checkRelease(sc, where, models));
    if (sc.onboarding || sc.account || sc.id === 'onboarding') parts.push(checkOnboarding(sc, where, models));
    for (const p of parts) { nV3 += p.n; p.errs.forEach(err); }
    for (const b of sc.benches) for (const c of b.checks) { const k = `${c.plain_name}|${c.short_name}`; if (plainById.has(c.id) && plainById.get(c.id) !== k) err(where(`check ${c.id}: plain names differ between files`)); plainById.set(c.id, k); }
  }
  function est(outcomes, rm, vk) {
    const n = outcomes.length; let s = 0, s2 = 0, j = 0;
    for (const ch of outcomes) { const v = SCORE[ch]; s += v; s2 += v * v; if (JUDGED.has(ch)) j++; }
    const mean = s / n, vr = (s2 - n * mean * mean) / (n - 1), f = j / n;
    return { est: mean + f * rm, se: Math.sqrt(vr / n + f * f * vk) };
  }
  const pinned = checkPinned(data); nV3 += pinned.n; pinned.errs.forEach(err);
  const cat = checkCatalogue(data['models.json'] || {}); cat.errs.forEach(err);
  const v4 = checkV4(data); v4.errs.forEach(err);
  console.log(`\ncheck: ${files.length} files, ${(total / 1e6).toFixed(2)} MB, ${nRuns} runs, ${nCases} cases, ${nV2} v2 assertions, ${nV3} v3 assertions, ${cat.n} catalogue assertions (${cat.summary}), ${v4.n} v4 assertions`);
  const h = homeExample();
  console.log(`home-page example: holds only for margins ${h.holdsFor ? h.holdsFor.join('–') : 'none'} points; at margin 5 it gives ${h.at5.join(', ')}; at 2: ${h.at2.join(', ')}`);
  if (errors.length) { console.log(errors.join('\n')); console.log(`CHECK FAILED: ${errors.length} problem(s)`); return false; }
  console.log('CHECK PASSED: verdicts match intervals and margins; intervals match outcomes and labels; cost deltas match tokens × prices; all references resolve; JSON parses; size ≤ 4 MB; switch only for BH-adjusted non-inferior cells; plans move only to switch (or marked best available); early stops follow the stopping rule; budgets, agreement, freshness, capture, review and sign-off figures recompute from the data; Home statuses, spend, needs-you, changes and series, the plain Slack and PR figures, onboarding and account recompute from the data, and every check has a plain name; v4 speed, rate-limit, token count, cost hint, capture cap, calibration family and post-switch fields are consistent and plain');
  return true;
}


// ---------------------------------------------------------------- v2 (docs/11-v2-spec.md §3.4, §4)
const ROLES = ['admin', 'editor', 'approver', 'reviewer', 'viewer'];
const RESERVED = ['live', 'capture', 'connect'];
function jsBits(P, Q) {
  const keys = [...new Set([...Object.keys(P), ...Object.keys(Q)])];
  const sp = keys.reduce((a, k) => a + (P[k] || 0), 0), sq = keys.reduce((a, k) => a + (Q[k] || 0), 0);
  let d = 0;
  for (const k of keys) { const p = (P[k] || 0) / sp, q = (Q[k] || 0) / sq, m = (p + q) / 2; if (p > 0) d += 0.5 * p * Math.log2(p / m); if (q > 0) d += 0.5 * q * Math.log2(q / m); }
  return d;
}
function wilson(k, n, z = 1.959964) { const p = k / n, d = 1 + (z * z) / n, c = (p + (z * z) / (2 * n)) / d, h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d; return [100 * p, 100 * (c - h), 100 * (c + h)]; }
const near = (a, b, tol) => Math.abs(a - b) <= tol;

function checkV2(sc, where, err, { benches, contenders, caseRef, runIds, stopped, models }) {
  const refs = new Set(); let n = 0;
  const ok = (cond, msg) => { n++; if (!cond) err(where(msg)); };
  const wl = Object.fromEntries(sc.workloads.map((w) => [w.id, w]));
  const allRuns = new Map(); for (const s of sc.snapshots) for (const r of s.runs) allRuns.set(r.id, r);
  for (const w of sc.workloads) ok(!RESERVED.includes(w.id), `workload id ${w.id} is reserved`);
  for (const d of sc.bench_diffs) {
    const a = benches[d.from_bench_id], b = benches[d.to_bench_id];
    if (!a || !b) { ok(false, `bench diff ${d.from_bench_id} → ${d.to_bench_id}: unknown bench`); continue; }
    const P = Object.fromEntries(a.strata.map((s) => [s.id, s.share_of_traffic_pct])), Q = Object.fromEntries(b.strata.map((s) => [s.id, s.share_of_traffic_pct]));
    ok(near(jsBits(P, Q), d.js_divergence, 1e-4), `bench diff ${d.to_bench_id}: JS divergence ${d.js_divergence} ≠ strata ${jsBits(P, Q).toFixed(4)}`);
  }

  // deployment and members
  const d = sc.deployment, members = sc.members || [];
  const handles = new Set(members.map((m) => m.handle)), person = (h) => handles.has(h);
  if (d) {
    ok(['cloud', 'self_hosted'].includes(d.mode), `deployment mode ${d.mode}`);
    ok(d.mode === 'cloud' ? d.license === null : ['community', 'enterprise'].includes(d.license), 'license must be null on Cloud and set when self-hosted');
    ok(d.mode === 'cloud' || d.region === null, 'region is Cloud only');
    ok(/\/v1\/traces$/.test(d.ingest_url), 'ingest_url must end in /v1/traces');
    const eps = new Set(d.provider_keys.map((k) => k.endpoint));
    for (const c of sc.contenders) ok(eps.has(c.endpoint), `no provider key for contender endpoint ${c.endpoint}`);
    for (const k of d.provider_keys) {
      refs.add(k.id);
      ok(k.storage === (d.mode === 'cloud' ? 'encrypted' : 'env'), `key ${k.id}: storage ${k.storage} in ${d.mode}`);
      ok(k.storage === 'env' ? !!k.env_var && k.last4 === null : k.env_var === null && /^[0-9a-f]{4}$/.test(k.last4), `key ${k.id}: env_var/last4`);
      ok(person(k.added_by) || k.added_by === 'modelsure', `key ${k.id}: added_by ${k.added_by} is not a member`);
    }
  }
  for (const m of members) {
    refs.add(m.handle);
    ok(ROLES.includes(m.role), `member ${m.handle}: role ${m.role}`);
    ok(['account', 'review_link'].includes(m.access), `member ${m.handle}: access`);
    ok(m.access === 'account' || m.role === 'reviewer', `member ${m.handle}: only reviewers use review links`);
    ok(d?.mode !== 'cloud' || m.access === 'account', `member ${m.handle}: Cloud members have accounts`);
    ok(person(m.invited_by) || m.invited_by === 'modelsure', `member ${m.handle}: invited_by ${m.invited_by} unknown`);
    ok(m.workload_ids === null || m.workload_ids.every((w) => wl[w]), `member ${m.handle}: unknown workload`);
    ok(m.joined_at === null || m.joined_at >= m.invited_at, `member ${m.handle}: joined before invited`);
  }
  if (members.length) for (const a of sc.activity) ok(person(a.actor) || ['watch', 'modelsure'].includes(a.actor), `activity actor ${a.actor} is not a member`);

  // labels: reviewers resolve; a second review always follows a first review of the same case and contender
  for (const b of sc.benches) for (const l of b.labels) {
    if (l.reviewer !== undefined) ok(person(l.reviewer), `label on ${l.case_id}: reviewer ${l.reviewer} is not a member`);
    if (l.second_review) {
      const first = b.labels.find((x) => !x.second_review && x.case_id === l.case_id && x.contender_id === l.contender_id);
      ok(first && first.reviewer !== l.reviewer, `second review on ${l.case_id} has no first review by another reviewer`);
    }
  }

  // capture
  if (sc.capture) {
    const c = sc.capture;
    ok(c.default_sample_rate >= 0 && c.default_sample_rate <= 1, 'capture: default sample rate');
    ok(c.stored_bodies === sc.sources.reduce((a, s) => a + s.bodies_captured, 0), `capture: stored_bodies ${c.stored_bodies} ≠ bodies captured by sources`);
    ok(c.max_stored_bodies === null || c.stored_bodies <= c.max_stored_bodies, 'capture: stored bodies above the cap');
    for (const w of c.workloads) {
      ok(!!wl[w.workload_id], `capture: unknown workload ${w.workload_id}`);
      ok(w.sample_rate >= 0 && w.sample_rate <= 1, `capture ${w.workload_id}: sample rate`);
      ok(wl[w.workload_id] && w.records_per_day === Math.round(wl[w.workload_id].monthly_volume / 30), `capture ${w.workload_id}: records_per_day ≠ monthly volume / 30`);
    }
  }

  // budget: spend is recomputed from the runs; never above the cap unless a run was held
  const b = sc.budget;
  if (b) {
    const runs = [...allRuns.values()].filter((r) => !r.cached && r.started_at.startsWith(b.month));
    const spent = runs.reduce((a, r) => a + r.run_cost_usd, 0);
    ok(near(spent, b.spent_usd, 0.01), `budget: spent ${b.spent_usd} ≠ run costs in ${b.month} ${spent.toFixed(2)}`);
    ok(b.monthly_usd === null || b.spent_usd <= b.monthly_usd || b.held_runs.length > 0, 'budget: spent above the monthly cap with no held run');
    ok(['share_of_spend', 'manual'].includes(b.allocation), 'budget: allocation');
    const saved = stopped.filter(({ r }) => runs.includes(r)).reduce((a, { r, full }) => a + (r.run_cost_usd * (full - r.n)) / r.n, 0);
    ok(near(saved, b.saved_by_early_stop_usd, 0.01), `budget: saved_by_early_stop ${b.saved_by_early_stop_usd} ≠ ${saved.toFixed(2)}`);
    ok(b.early_stop || saved === 0, 'budget: runs stopped early while early stopping is off');
    for (const x of b.workloads) {
      ok(!!wl[x.workload_id], `budget: unknown workload ${x.workload_id}`);
      const ws = runs.filter((r) => benches[r.bench_id].workload_id === x.workload_id).reduce((a, r) => a + r.run_cost_usd, 0);
      ok(near(ws, x.spent_usd, 0.01), `budget ${x.workload_id}: spent ${x.spent_usd} ≠ ${ws.toFixed(2)}`);
      if (b.allocation === 'share_of_spend' && !x.pinned && b.monthly_usd !== null) ok(near(x.allocated_usd, (b.monthly_usd * wl[x.workload_id].share_of_spend_pct) / 100, 0.01), `budget ${x.workload_id}: allocation ≠ monthly × share of spend`);
    }
    ok(near(b.workloads.reduce((a, x) => a + x.spent_usd, 0), b.spent_usd, 0.01 * (b.workloads.length + 1)), 'budget: workloads do not sum to spent');
    for (const h of b.held_runs) ok(benches[h.bench_id] && contenders[h.contender_id] && h.reason === 'budget_reached', `budget: held run ${h.bench_id} × ${h.contender_id} unknown`);
    const nr = sc.live?.next_run;
    const committed = nr && nr.at.startsWith(b.month) ? nr.estimate.usd : 0;
    ok(near(b.committed_usd, committed, 0.01), `budget: committed ${b.committed_usd} ≠ next run estimate ${committed}`);
  }

  // live: records add up; freshness recomputes from today's strata; statuses follow the thresholds
  const L = sc.live;
  if (L) {
    ok(L.records_today === L.workloads.reduce((a, w) => a + w.records_today, 0) + L.new_workloads.reduce((a, w) => a + w.records_today, 0), 'live: records_today ≠ workloads + new workloads');
    ok(L.bodies_today >= L.workloads.reduce((a, w) => a + w.bodies_today, 0), 'live: bodies_today below the workloads');
    for (const w of L.workloads) {
      const W = wl[w.workload_id], f = w.freshness, bench = benches[f.bench_id];
      ok(!!W && f.bench_id === W.current_bench_id, `live ${w.workload_id}: freshness is not on the current bench`);
      ok(w.bodies_today === Math.round(w.records_today * w.sample_rate), `live ${w.workload_id}: bodies ≠ records × sample rate`);
      const cap = sc.capture?.workloads.find((x) => x.workload_id === w.workload_id);
      ok(!cap || cap.sample_rate === w.sample_rate, `live ${w.workload_id}: sample rate differs from capture`);
      if (!bench) continue;
      const S = f.sample_strata || [], N = S.reduce((a, x) => a + x.records, 0);
      ok(N === w.bodies_today, `live ${w.workload_id}: sampled strata ${N} ≠ bodies today ${w.bodies_today}`);
      const P = Object.fromEntries(bench.strata.map((s) => [s.id, s.share_of_traffic_pct])), Q = Object.fromEntries(S.map((x) => [x.stratum, x.records]));
      const js = jsBits(P, Q), covers = (100 * S.filter((x) => x.stratum in P).reduce((a, x) => a + x.records, 0)) / N;
      ok(near(js, f.js_divergence, 1e-4), `live ${w.workload_id}: JS ${f.js_divergence} ≠ strata ${js.toFixed(4)}`);
      ok(near(covers, f.covers_pct, 0.051), `live ${w.workload_id}: covers ${f.covers_pct} ≠ ${covers.toFixed(2)}`);
      const newCluster = S.some((x) => !(x.stratum in P) && (100 * x.records) / N >= 5);
      const status = f.js_divergence > f.threshold || newCluster ? 'refresh_proposed' : f.js_divergence > f.threshold / 2 ? 'drifting' : 'current';
      ok(status === f.status, `live ${w.workload_id}: status ${f.status} but thresholds say ${status}`);
      if (f.status === 'refresh_proposed') {
        const pb = benches[f.proposed_bench_id];
        ok(pb && pb.workload_id === w.workload_id && pb.version === bench.version + 1, `live ${w.workload_id}: proposed bench ${f.proposed_bench_id} unknown`);
        ok(sc.bench_diffs.some((x) => x.from_bench_id === bench.id && x.to_bench_id === f.proposed_bench_id), `live ${w.workload_id}: no version diff for the proposed refresh`);
      } else ok(f.proposed_bench_id === null, `live ${w.workload_id}: proposed bench without a proposal`);
      if (f.top_shift) ok(near(f.top_shift.share_live_pct, (100 * (Q[f.top_shift.stratum] || 0)) / N, 0.051), `live ${w.workload_id}: top shift live share`);
    }
    for (const x of L.new_workloads) { ok(!wl[x.proposed_name] && !RESERVED.includes(x.proposed_name), `live: new workload ${x.proposed_name} already exists or is reserved`); ok(near(x.share_pct, (100 * x.records_today) / L.records_today, 0.051), `live: share of ${x.proposed_name}`); }
    if (L.next_run) {
      const e = L.next_run.estimate;
      for (const id of L.next_run.bench_ids) ok(!!benches[id], `live: next run bench ${id} unknown`);
      ok(e.usd_low <= e.usd && e.usd <= e.usd_high, 'live: estimate range');
      if (b) { ok(near(e.budget_left_usd, b.monthly_usd - b.spent_usd, 0.011), 'live: budget_left ≠ monthly − spent'); ok(near(e.over_budget_usd, Math.max(0, e.usd - e.budget_left_usd), 0.011), 'live: over_budget'); }
    }
  }

  // rubrics, assignments, agreement, curation
  for (const r of sc.rubrics || []) {
    const W = wl[r.workload_id]; refs.add(r.workload_id);
    ok(!!W, `rubric: unknown workload ${r.workload_id}`);
    ok(person(r.updated_by) || r.updated_by === 'modelsure', `rubric ${r.workload_id}: updated_by unknown`);
    ok(r.double_review_share >= 0 && r.double_review_share <= 1, `rubric ${r.workload_id}: double review share`);
    for (const c of r.criteria) ok(c.from_check_id === null || benches[W?.current_bench_id]?.checks.some((k) => k.id === c.from_check_id), `rubric ${r.workload_id}: criterion ${c.id} cites unknown check`);
  }
  for (const a of sc.review_assignments || []) {
    refs.add(a.id);
    const bench = benches[a.bench_id];
    ok(!!bench && !!contenders[a.contender_id], `assignment ${a.id}: unknown bench or contender`);
    ok(person(a.reviewer) && person(a.assigned_by), `assignment ${a.id}: reviewer or assigner is not a member`);
    for (const id of a.case_ids) { caseRef(id, `assignment ${a.id}`); ok(id.startsWith(a.bench_id + ':'), `assignment ${a.id}: case ${id} is on another bench`); }
    if (!bench) continue;
    // done = assignment cases with a first label by the reviewer (a case labelled for two contenders counts once)
    const inA = new Set(a.case_ids), mine = bench.labels.filter((l) => inA.has(l.case_id));
    const doneCases = new Set(mine.filter((l) => !l.second_review && l.reviewer === a.reviewer).map((l) => l.case_id)).size;
    ok(a.done === doneCases, `assignment ${a.id}: done ${a.done} ≠ labelled cases ${doneCases}`);
    ok(a.double_reviewed === mine.filter((l) => l.second_review).length, `assignment ${a.id}: double_reviewed ≠ second reviews`);
    ok(new Set(a.case_ids).size === a.case_ids.length && (a.status === 'done') === (a.done === a.case_ids.length), `assignment ${a.id}: duplicate cases or wrong status`);
    const rub = (sc.rubrics || []).find((r) => r.workload_id === bench.workload_id);
    if (rub && mine.some((l) => l.second_review)) ok(a.double_reviewed === Math.round(rub.double_review_share * a.case_ids.length), `assignment ${a.id}: double review ≠ rubric share × cases`);
    for (const l of mine) for (const c of l.criteria || []) ok(rub?.criteria.some((x) => x.id === c), `assignment ${a.id}: label ticks unknown criterion ${c}`);
  }
  for (const g of sc.agreement || []) {
    const bench = benches[g.bench_id];
    if (!bench) { ok(false, `agreement: unknown bench ${g.bench_id}`); continue; }
    const pairs = bench.labels.filter((l) => l.second_review).map((s) => [bench.labels.find((f) => !f.second_review && f.case_id === s.case_id && f.contender_id === s.contender_id), s]);
    const agreed = pairs.filter(([f, s]) => f.human === s.human).length, [p, lo, hi] = wilson(agreed, pairs.length);
    ok(g.double_reviewed === pairs.length && g.agreed === agreed, `agreement ${g.bench_id}: ${g.agreed}/${g.double_reviewed} ≠ labels ${agreed}/${pairs.length}`);
    ok(near(g.pct, p, 0.051) && near(g.ci95_low, lo, 0.051) && near(g.ci95_high, hi, 0.051), `agreement ${g.bench_id}: ${g.pct} [${g.ci95_low}, ${g.ci95_high}] ≠ Wilson ${p.toFixed(1)} [${lo.toFixed(1)}, ${hi.toFixed(1)}]`);
    ok(g.disagreements.length === pairs.length - agreed && g.disagreements.every((x) => pairs.some(([f, s]) => f.case_id === x.case_id && f.human === x.a.human && s.human === x.b.human && f.reviewer === x.a.reviewer && s.reviewer === x.b.reviewer)), `agreement ${g.bench_id}: disagreements do not match labels`);
  }
  for (const c of sc.curation || []) {
    refs.add(c.id); refs.add(c.case_id);
    const bench = benches[c.bench_id];
    ok(!!bench && c.applies_to_version === bench.version + 1, `curation ${c.id}: applies_to_version must be bench version + 1`);
    caseRef(c.case_id, `curation ${c.id}`);
    ok(c.case_id.startsWith(c.bench_id + ':'), `curation ${c.id}: case on another bench`);
    ok(person(c.by) && ['admin', 'editor', 'approver'].includes(members.find((m) => m.handle === c.by)?.role), `curation ${c.id}: ${c.by} may not curate`);
    ok(['approve', 'remove', 'baseline_wrong'].includes(c.action), `curation ${c.id}: action`);
  }

  // sign-offs: switch moves (or least bad), runs resolve, hash of the recorded diff
  for (const so of sc.sign_offs || []) {
    refs.add(so.id);
    const snap = sc.snapshots.find((s) => s.id === so.snapshot_id), plan = snap?.cost_projection.plans.find((p) => p.id === so.plan_id);
    ok(!!snap && (so.plan_id === null || (plan && plan.kind === 'cheapest_safe')), `sign-off ${so.id}: snapshot or plan unknown, or a what-if plan`);
    ok(['admin', 'approver'].includes(members.find((m) => m.handle === so.approver)?.role), `sign-off ${so.id}: ${so.approver} is not an approver`);
    ok(so.note.trim().length > 0, `sign-off ${so.id}: note is required`);
    for (const m of so.moves) {
      const r = snap?.runs.find((x) => x.id === m.run_id);
      ok(r && benches[r.bench_id].workload_id === m.workload_id && r.contender_id === m.to_contender_id && r.verdict === m.verdict, `sign-off ${so.id}: move ${m.workload_id} does not match run ${m.run_id}`);
      ok(m.verdict === 'switch' || m.least_bad, `sign-off ${so.id}: ${m.workload_id} is ${m.verdict} and not least bad`);
      ok(wl[m.workload_id]?.baseline_contender_id === m.from_contender_id, `sign-off ${so.id}: from ≠ baseline`);
      ok(!plan || plan.workloads_moved.includes(m.workload_id), `sign-off ${so.id}: ${m.workload_id} is not moved by the plan`);
    }
    if (so.diff_format === 'litellm') ok(sha256(litellmDiff(so.moves, contenders)) === so.diff_sha256, `sign-off ${so.id}: diff hash does not match the moves`);
    ok(sc.activity.some((a) => a.action === 'signoff.recorded' && a.refs.includes(so.id) && a.actor === so.approver && a.at === so.recorded_at), `sign-off ${so.id}: no audit entry`);
  }
  return { refs, n };
}
// ---------------------------------------------------------------- v3 (docs/12-plain-language-and-cloud.md §6.3, §7)
// Every Home figure is recomputed here from the data it summarises, with an implementation separate from generate.mjs.
const DAY = 86_400_000;
const dayDiff = (a, b) => Math.round((Date.parse(b.slice(0, 10)) - Date.parse(a.slice(0, 10))) / DAY);
const r2 = (x) => Math.round(x * 100) / 100;
const dollars = (x) => '$' + Math.round(x).toLocaleString('en-US');
// docs/12 §10.3, the words never allowed in Simple text (method words are checked separately: allowed only under "How this was measured")
const NEVER = /\b(baseline|contenders?|candidates?|bench|margin|intervals?|noise floor|judge[ -]only|step-level|single-call|strata|stratum|least bad|eval budget|drift|drifting|freshness|verdicts?|matrix|cells?|snapshot|labels?|labelled|labelling|rubrics?|curation|curate|sign-off|signed off|bodies|fingerprints?|snapshots|replay|private beta|request access)\b|\bn=\d/i;
const METHOD = /\b(FDR|false discovery|Benjamini|Hochberg|calibration|calibrated|non-inferior|non-inferiority|p-value|Wilson|Jensen|divergence|bits|confidence)\b|\d+(\.\d+)?% (interval|level)/i;

// Keys whose values are code (ids, enums, references, field-like values) or the customer's own content (prompts, messages,
// model answers, tool schemas) rather than ModelSure's sentences. text_detail is the Detailed form the spec keeps as it was.
const NOT_PROSE = new Set(['id', 'role', 'human', 'judge', 'winner', 'status', 'replay_level', 'action', 'kind', 'outcome', 'outcomes', 'lock_hash', 'diff_sha256',
  'messages', 'output', 'baseline', 'system_prompt', 'tools', 'text_detail', 'refs', 'ref', 'fingerprint', 'proposed_name', 'stratum', 'strata', 'sample_strata', 'top_shift',
  'channel', 'target', 'endpoint', 'env_var', 'provider', 'mode', 'calibration_mode', 'task_type', 'judge_policy', 'storage', 'access', 'allocation', 'method',
  'price_source', 'endpoint_kind', 'prompt_version', 'reasoning_effort', 'content_capture', 'diff_format', 'channels', 'triggers', 'provider_filter', 'scope_bench_ids',
  'case_ids', 'run_ids', 'notification_ids', 'model_ids', 'workload_ids', 'bench_ids', 'languages', 'check_id', 'tag', 'verdict', 'model_verdict', 'step', 'via', 'group', 'email', 'handle']);
function visibleStrings(sc) {
  const out = [];
  const walk = (v, path, key) => {
    if (typeof v === 'string') { if (/\s/.test(v) && !/_id$|_at$|_on$|^as_of$|^day_start$|^url$|_url$/.test(key)) out.push([path, v]); return; }
    if (Array.isArray(v)) { v.forEach((x) => walk(x, path + '[]', key)); return; }
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { const named = /^[a-z_0-9]+$/.test(k); if (named && NOT_PROSE.has(k)) continue; walk(x, named ? `${path}.${k}` : `${path}.*`, named ? k : key); }
  };
  for (const [k, v] of Object.entries(sc)) if (!NOT_PROSE.has(k)) walk(v, k, k);
  return out;
}

/** §6.3, first match wins. */
function expectedStatus(sc, w) {
  const snap = sc.snapshots[sc.snapshots.length - 1], cp = snap.cost_projection, bw = cp.by_workload.find((x) => x.workload_id === w.id);
  const runs = snap.runs.filter((r) => r.bench_id === w.current_bench_id);
  const cheapest = (pred) => runs.filter(pred).reduce((best, r) => (!best || r.cost_delta_pct < best.cost_delta_pct || (r.cost_delta_pct === best.cost_delta_pct && r.contender_id < best.contender_id) ? r : best), null);
  const now = bw ? bw.baseline_monthly_usd : w.monthly_cost_usd, mon = (cid) => bw?.per_contender_monthly_usd[cid] ?? null;
  const e = { workload_id: w.id, kind: null, current_contender_id: w.baseline_contender_id, model_id: null, model_verdict: null, tag: null, monthly_now_usd: now, monthly_model_usd: null,
    retires_on: w.baseline_retires_on, days_left: w.baseline_retires_on ? dayDiff(sc.as_of, w.baseline_retires_on) : null, unsettled_model_id: null, unsettled_saving_usd: null,
    reviews_left: null, review_model_id: null, assignment_id: null, sign_off_id: null, approver: null, decided_on: null, traffic_still_on_current: null };
  if (!runs.length) return { ...e, kind: 'no_results' };
  const open = (sc.review_assignments || []).filter((a) => a.bench_id === w.current_bench_id && a.status === 'open')[0];
  if (open) { e.reviews_left = open.case_ids.length - open.done; e.review_model_id = open.contender_id; e.assignment_id = open.id; }
  else { const st = snap.bench_states.find((b) => b.bench_id === w.current_bench_id), b = sc.benches.find((x) => x.id === w.current_bench_id); const k = (b.label_target || 0) - st.label_count; if (k > 0) e.reviews_left = k; }
  const model = (cid) => { e.model_id = cid; e.model_verdict = runs.find((r) => r.contender_id === cid)?.verdict ?? null; e.monthly_model_usd = mon(cid); };
  const unsettled = () => { const m = runs.find((r) => r.contender_id === e.model_id); const u = cheapest((r) => r.verdict === 'not_enough_evidence' && r.cost_delta_pct <= -10 && (!m || r.cost_delta_pct < m.cost_delta_pct)); if (u) { e.unsettled_model_id = u.contender_id; e.unsettled_saving_usd = r2(now - mon(u.contender_id)); } };
  const so = (sc.sign_offs || []).filter((s) => s.moves.some((m) => m.workload_id === w.id)).sort((a, b) => b.recorded_at.localeCompare(a.recorded_at))[0];
  if (so) { const mv = so.moves.find((m) => m.workload_id === w.id); model(mv.to_contender_id);
    return { ...e, kind: 'decided', model_verdict: mv.verdict, tag: mv.least_bad ? 'closest option' : null, sign_off_id: so.id, approver: so.approver, decided_on: so.recorded_at.slice(0, 10), traffic_still_on_current: w.baseline_contender_id === mv.from_contender_id }; }
  if (e.days_left !== null && e.days_left >= 0 && e.days_left <= 90) { model(snap.rankings.find((r) => r.workload_id === w.id).best_contender_id); e.tag = e.model_verdict === 'switch' ? 'best available' : 'closest option'; unsettled(); return { ...e, kind: 'retiring' }; }
  const sw = cheapest((r) => r.verdict === 'switch' && r.cost_delta_pct <= -10);
  if (sw) { model(sw.contender_id); unsettled(); return { ...e, kind: 'better_option' }; }
  const ne = cheapest((r) => r.verdict === 'not_enough_evidence' && r.cost_delta_pct <= -10);
  if (ne) { model(ne.contender_id); return { ...e, kind: 'needs_review' }; }
  return { ...e, kind: 'right_model' };
}

function checkV3(sc, where, models) {
  let n = 0; const errs = [], ok = (c, m) => { n++; if (!c) errs.push(where(m)); };
  const snap = sc.snapshots[sc.snapshots.length - 1], cp = snap.cost_projection, d = sc.dashboard, wl = Object.fromEntries(sc.workloads.map((w) => [w.id, w]));
  const contenderModel = (cid) => sc.contenders.find((c) => c.id === cid)?.model_id;
  // plain names
  for (const b of sc.benches) for (const c of b.checks) {
    ok(typeof c.plain_name === 'string' && c.plain_name.length > 0 && typeof c.short_name === 'string' && c.short_name.length > 0 && c.short_name.length <= 20, `check ${c.id} on ${b.id}: plain_name and short_name (≤ 20) required`);
    ok(!NEVER.test(c.plain_name) && !NEVER.test(c.short_name) && !METHOD.test(c.plain_name), `check ${c.id}: plain names use a retired word`);
  }
  if (!d) { ok(false, 'no dashboard'); return { n, errs }; }
  ok(d.as_of === sc.as_of, 'dashboard as_of ≠ scenario as_of');
  // statuses
  ok(d.workloads.length === sc.workloads.length && d.workloads.every((s, i) => s.workload_id === sc.workloads[i].id), 'dashboard workloads ≠ scenario workloads, in order');
  for (const s of d.workloads) {
    const e = expectedStatus(sc, wl[s.workload_id] || {});
    for (const k of Object.keys(e)) ok(JSON.stringify(s[k]) === JSON.stringify(e[k]) || (typeof e[k] === 'number' && typeof s[k] === 'number' && Math.abs(e[k] - s[k]) <= 0.011), `status ${s.workload_id}.${k}: ${JSON.stringify(s[k])} ≠ recomputed ${JSON.stringify(e[k])}`);
    ok(Object.keys(s).length === Object.keys(e).length, `status ${s.workload_id}: unexpected fields`);
  }
  // spend
  const sp = d.spend, plan = cp.plans.find((p) => p.kind === 'cheapest_safe'), sch = [...cp.scheduled].sort((a, b) => a.effective_on.localeCompare(b.effective_on))[0];
  ok(Math.abs(sp.now_usd - cp.current_monthly_usd) < 0.005 && Math.abs(sp.now_usd - sc.workloads.reduce((a, w) => a + w.monthly_cost_usd, 0)) < 0.02, `spend now ${sp.now_usd} ≠ cost projection and workloads`);
  ok(sch ? sp.scheduled && sp.scheduled.model_id === sch.model_id && sp.scheduled.effective_on === sch.effective_on && sp.scheduled.usd === sch.monthly_usd : sp.scheduled === null, 'spend scheduled ≠ cost projection');
  ok(plan ? sp.best_plan_id === plan.id && sp.best_usd === plan.monthly_usd && Math.abs(sp.best_low_usd - (cp.current_monthly_usd - plan.savings_high_usd)) < 0.011 && Math.abs(sp.best_high_usd - (cp.current_monthly_usd - plan.savings_low_usd)) < 0.011 : sp.best_plan_id === null, 'spend best plan ≠ cheapest_safe plan');
  ok(sp.best_low_usd === null || (sp.best_low_usd <= sp.best_usd && sp.best_usd <= sp.best_high_usd), 'spend best range does not contain the estimate');
  const decided = d.workloads.filter((s) => s.kind === 'decided');
  ok(Math.abs(sp.decided_saving_usd - decided.reduce((a, s) => a + s.monthly_now_usd - s.monthly_model_usd, 0)) < 0.011, 'spend decided_saving ≠ Σ (now − model) over decided workloads');
  // needs you: the expected set, then order (due date, then time)
  const exp = [];
  for (const a of sc.review_assignments || []) if (a.status === 'open') exp.push({ kind: 'review', ref: a.id, workload_ids: [sc.benches.find((b) => b.id === a.bench_id).workload_id], model_id: a.contender_id, due_on: a.due_on, count: a.case_ids.length - a.done, total: a.case_ids.length });
  const dec = d.workloads.filter((s) => s.kind === 'retiring' && s.tag === 'best available');
  for (const mid of new Set(dec.map((s) => s.model_id))) { const ws = dec.filter((s) => s.model_id === mid); exp.push({ kind: 'decision', ref: null, model_id: mid, workload_ids: ws.map((s) => s.workload_id), due_on: ws.map((s) => s.retires_on).sort()[0] }); }
  for (const so of sc.sign_offs || []) { const ws = decided.filter((s) => s.sign_off_id === so.id && s.traffic_still_on_current); if (ws.length) exp.push({ kind: 'apply_decision', ref: so.id, workload_ids: ws.map((s) => s.workload_id), model_id: ws[0].current_contender_id }); }
  for (const w of sc.live?.workloads || []) if (w.freshness.status === 'refresh_proposed') exp.push({ kind: 'refresh', ref: w.freshness.proposed_bench_id, workload_ids: [w.workload_id] });
  for (const x of sc.live?.new_workloads || []) exp.push({ kind: 'new_workload', ref: x.proposed_name, pct: x.share_pct, at: x.first_seen_at });
  for (const m of sc.members || []) if (m.joined_at === null) exp.push({ kind: 'invite_pending', ref: m.handle, at: m.invited_at });
  if (sc.budget?.held_runs.length) exp.push({ kind: 'budget', count: sc.budget.held_runs.length });
  for (const s of sc.sources) if (['degraded', 'paused'].includes(s.status)) exp.push({ kind: 'source_issue', ref: s.id });
  for (const x of sc.onboarding?.suggestions || []) if (!x.provider_key_present) exp.push({ kind: 'add_key', model_id: x.model_id, ref: models[x.model_id]?.provider });
  ok(d.needs_you.length === exp.length, `needs_you has ${d.needs_you.length} items, expected ${exp.length}`);
  for (const e of exp) {
    const got = d.needs_you.find((i) => i.kind === e.kind && (e.ref === undefined || i.ref === e.ref) && (e.model_id === undefined || i.model_id === e.model_id));
    ok(!!got && Object.entries(e).every(([k, v]) => JSON.stringify(got[k]) === JSON.stringify(v)), `needs_you ${e.kind} ${e.ref ?? e.model_id ?? ''}: missing or ${JSON.stringify(got)} ≠ ${JSON.stringify(e)}`);
  }
  for (let i = 1; i < d.needs_you.length; i++) { const a = d.needs_you[i - 1], b = d.needs_you[i]; ok((a.due_on || '9999') < (b.due_on || '9999') || ((a.due_on || '9999') === (b.due_on || '9999') && a.at <= b.at), 'needs_you not ordered oldest due first'); }
  for (const i of d.needs_you) { ok(i.workload_ids.every((w) => wl[w]), `needs_you ${i.id}: unknown workload`); ok(i.model_id === null || sc.contenders.some((c) => c.id === i.model_id) || models[i.model_id], `needs_you ${i.id}: unknown model`); }
  // changes: last 14 days, newest first, each traceable to its source record
  const from = Date.parse(sc.as_of) - 14 * DAY, inWin = (t) => Date.parse(t) >= from && Date.parse(t) <= Date.parse(sc.as_of);
  for (const c of d.changes) ok(inWin(c.at), `change ${c.id} is outside the last 14 days`);
  for (let i = 1; i < d.changes.length; i++) ok(d.changes[i - 1].at >= d.changes[i].at, 'changes not newest first');
  const has = (kind, pred) => d.changes.some((c) => c.kind === kind && pred(c));
  for (const m of Object.values(models)) if (m.released_on) {
    const ev = sc.watch_events.find((e) => e.kind === 'released' && e.model_ids.includes(m.id)), at = ev ? ev.detected_at : `${m.released_on}T00:00:00Z`;
    if (!inWin(at)) continue;
    const runs = snap.runs.filter((r) => contenderModel(r.contender_id) === m.id && sc.contenders.find((c) => c.id === r.contender_id).role === 'contender');
    const cnt = (v) => runs.filter((r) => r.verdict === v).length;
    ok(has('model_released', (c) => c.model_ids[0] === m.id && c.at === at && (runs.length ? c.figures.switch === cnt('switch') && c.figures.not_enough_evidence === cnt('not_enough_evidence') && c.figures.dont_switch === cnt('dont_switch') && c.workload_ids.length === runs.length : Object.keys(c.figures).length === 0)), `change: release of ${m.id} missing or its counts differ from the runs`);
  }
  for (const ev of sc.watch_events) if (inWin(ev.detected_at)) {
    if (ev.kind === 'repriced') for (const mid of ev.model_ids) { const m = models[mid]; ok(has('price_change', (c) => c.ref === ev.id && c.model_ids[0] === mid && Math.abs(c.figures.ratio - m.scheduled_price.input_price_per_m / m.input_price_per_m) < 0.01), `change: price change ${ev.id} missing or ratio differs from models.json`); }
    if (ev.kind === 'retiring') ok(has('retirement_announced', (c) => c.ref === ev.id), `change: retirement ${ev.id} missing`);
    if (ev.kind !== 'released' && ev.run_ids.length) {
      const runs = sc.snapshots.flatMap((s) => s.runs).filter((r) => ev.run_ids.includes(r.id));
      for (const cid of new Set(runs.map((r) => r.contender_id))) { const usd = runs.filter((r) => r.contender_id === cid && !r.cached).reduce((a, r) => a + r.run_cost_usd, 0); ok(has('tested', (c) => c.ref === ev.id && c.model_ids[0] === cid && Math.abs(c.figures.usd - usd) < 0.011), `change: tested ${cid} for ${ev.id} missing or spend differs`); }
    }
  }
  for (const so of sc.sign_offs || []) if (inWin(so.recorded_at)) ok(has('decision_recorded', (c) => c.ref === so.id && c.at === so.recorded_at && c.workload_ids.length === so.moves.length), `change: decision ${so.id} missing`);
  for (const df of sc.bench_diffs) { const to = sc.benches.find((b) => b.id === df.to_bench_id); if (inWin(df.created_at) && sc.workloads.some((w) => w.current_bench_id === to.id)) ok(has('benchmark_refreshed', (c) => c.ref === to.id && c.figures.version === to.version), `change: refresh to ${to.id} missing`); }
  for (const x of sc.live?.new_workloads || []) if (inWin(x.first_seen_at)) ok(has('workload_found', (c) => c.ref === x.proposed_name), `change: workload found ${x.proposed_name} missing`);
  for (const w of sc.live?.workloads || []) if (w.freshness.status === 'drifting') ok(has('traffic_changing', (c) => c.workload_ids[0] === w.workload_id && c.figures.pct === w.freshness.covers_pct), `change: traffic changing on ${w.workload_id} missing`);
  ok(d.changes.length === new Set(d.changes.map((c) => c.id)).size, 'change ids repeat');
  // series
  const S = d.series;
  if (S) {
    ok(S.days.length >= 1 && S.days.length <= 30 && S.days.every((x, i) => i === 0 || dayDiff(S.days[i - 1], x) === 1) && S.days[S.days.length - 1] < sc.as_of.slice(0, 10), 'series days: consecutive full days before as_of, at most 30');
    for (const k of ['requests', 'kept_in_full', 'testing_usd']) ok(S[k].length === S.days.length, `series ${k} length`);
    ok(S.spend_by_workload.length === sc.workloads.length, 'series: one spend row per workload');
    for (const row of S.spend_by_workload) {
      const w = wl[row.workload_id], mean = row.usd.reduce((a, x) => a + x, 0) / row.usd.length;
      ok(!!w && row.usd.length === S.days.length && row.usd.every((x) => x > 0), `series spend ${row.workload_id}: unknown workload or bad length`);
      if (w) ok(Math.abs(mean - w.monthly_cost_usd / 30) <= 0.01, `series spend ${row.workload_id}: daily mean ${mean.toFixed(3)} ≠ monthly cost / 30 = ${(w.monthly_cost_usd / 30).toFixed(3)}`);
    }
    const rates = (sc.capture?.workloads || []).map((x) => x.sample_rate).concat(sc.capture ? [sc.capture.default_sample_rate] : []), lo = Math.min(...rates), hi = Math.max(...rates);
    S.days.forEach((day, i) => ok(S.kept_in_full[i] <= S.requests[i] && S.kept_in_full[i] >= Math.floor(S.requests[i] * lo) - sc.workloads.length && S.kept_in_full[i] <= Math.ceil(S.requests[i] * hi), `series ${day}: kept in full outside the sampling rates`));
    const src = [...sc.sources].sort((a, b) => a.connected_at.localeCompare(b.connected_at))[0];
    const perDay = (sc.capture?.workloads || []).reduce((a, x) => a + x.records_per_day, 0);
    const cover = S.days.reduce((a, day) => a + Math.max(0, Math.min(1, (Date.parse(day) + DAY - Date.parse(src.connected_at)) / DAY)), 0);
    ok(Math.abs(S.requests.reduce((a, x) => a + x, 0) - perDay * cover) <= S.days.length * sc.workloads.length, 'series requests ≠ records per day × days connected');
    if (sc.live) {
      const known = sc.live.workloads.reduce((a, w) => a + w.records_today, 0), keptToday = sc.live.workloads.reduce((a, w) => a + w.bodies_today, 0);
      ok(Math.abs(S.requests.reduce((a, x) => a + x, 0) + known - src.records_ingested) <= 0.01 * src.records_ingested, 'series requests + today ≠ requests the source counted (±1%)');
      ok(Math.abs(S.kept_in_full.reduce((a, x) => a + x, 0) + keptToday - src.bodies_captured) <= 0.01 * src.bodies_captured, 'series kept in full + today ≠ requests the source kept (±1%)');
    }
    const runs = new Map(); for (const s of sc.snapshots) for (const r of s.runs) if (!r.cached) runs.set(r.id, r);
    S.days.forEach((day, i) => ok(Math.abs(S.testing_usd[i] - [...runs.values()].filter((r) => r.started_at.startsWith(day)).reduce((a, r) => a + r.run_cost_usd, 0)) < 0.006, `series testing ${day} ≠ runs started that day`));
    if (sc.budget) ok(Math.abs(S.days.reduce((a, day, i) => a + (day.startsWith(sc.budget.month) ? S.testing_usd[i] : 0), 0) - sc.budget.spent_usd) < 0.011 || S.days.some((x) => x.startsWith(sc.budget.month)) === false, 'series testing in the budget month ≠ budget spent');
  }
  // Simple notifications: the detail text is kept; the Simple text uses no retired word outside "Show the numbers"
  for (const nt of sc.notifications) if (nt.text_detail !== undefined) {
    const simple = nt.text.replace(/<details>[\s\S]*<\/details>/, '');
    ok(!NEVER.test(simple) && !METHOD.test(simple), `notification ${nt.id}: Simple text uses a retired or method word`);
    ok(nt.text_detail.length > 0 && nt.text_detail !== nt.text, `notification ${nt.id}: text_detail missing`);
  }
  for (const x of sc.onboarding?.suggestions || []) ok(!NEVER.test(x.reason) && !METHOD.test(x.reason), `suggestion ${x.model_id}: reason uses a retired word`);
  // every notification has its Simple form; every user-visible sentence in the scenario uses the §2.1 words
  for (const nt of sc.notifications) ok(typeof nt.text_detail === 'string', `notification ${nt.id}: no Simple form (text_detail missing)`);
  for (const [path, text] of visibleStrings(sc)) { const t = path.endsWith('notifications[].text') ? text.replace(/<details>[\s\S]*<\/details>/, '') : text; const m = t.match(NEVER) || t.match(METHOD); ok(!m, `${path}: "${m?.[0]}" in ${JSON.stringify(t.length > 90 ? t.slice(0, 90) + '…' : t)}`); }
  return { n, errs };
}

/** watch-release: the §3.5 Slack and §3.6 PR figures recompute from the event's runs and the cost projection. */
function checkRelease(sc, where, models) {
  let n = 0; const errs = [], ok = (c, m) => { n++; if (!c) errs.push(where(m)); };
  const ev = sc.watch_events.find((e) => e.id === 'evt-g37-release'), snap = sc.snapshots[sc.snapshots.length - 1], cp = snap.cost_projection;
  const runs = snap.runs.filter((r) => ev.run_ids.includes(r.id)), wOf = (r) => sc.benches.find((b) => b.id === r.bench_id).workload_id;
  const sw = runs.filter((r) => r.verdict === 'switch'), ne = runs.filter((r) => r.verdict === 'not_enough_evidence'), ds = runs.filter((r) => r.verdict === 'dont_switch');
  const slack = sc.notifications.find((x) => x.id === 'ntf-g37-slack').text, pr = sc.notifications.find((x) => x.id === 'ntf-g37-pr').text;
  ok(slack.split('\n')[0] === `gemini-3.7-flash was released on ${models['gemini-3.7-flash'].released_on}. ModelSure tested it on your ${runs.length} workloads: ${dollars(ev.spend_usd)} on your keys.`, 'Slack line 1');
  ok(slack.split('\n')[0] === 'gemini-3.7-flash was released on 2026-12-03. ModelSure tested it on your 24 workloads: $43 on your keys.', 'Slack line 1 ≠ docs/12 §3.7 #11');
  const cut = sw.map((r) => Math.round(Math.abs(r.cost_delta_pct)));
  ok(slack.includes(`${sw.length} can switch: as good as your current model (gemini-3.6-flash) and ${Math.min(...cut)}–${Math.max(...cut)}% cheaper.`), 'Slack switch line ≠ runs');
  const top3 = [...ne].sort((a, b) => wl(sc, wOf(b)).monthly_cost_usd - wl(sc, wOf(a)).monthly_cost_usd).slice(0, 3).map(wOf);
  ok(slack.includes(`${ne.length} can't tell yet: ${top3.join(', ')} and ${ne.length - 3} more.`) && slack.includes(`${ds.length} are worse.`), 'Slack counts or the three largest by spend ≠ runs');
  const ids = new Set(sw.map(wOf)), moved = cp.by_workload.reduce((a, w) => a + (ids.has(w.workload_id) ? w.per_contender_monthly_usd['gemini-3.7-flash'] : w.baseline_monthly_usd), 0);
  ok(slack.includes(`about ${dollars(moved)} a month, from ${dollars(cp.current_monthly_usd)} today\nand ${dollars(cp.scheduled[0].monthly_usd)} from ${cp.scheduled[0].effective_on}, when gemini-3.6-flash doubles in price.`), 'Slack bill line ≠ cost projection');
  ok(pr.startsWith(`### ModelSure · gemini-3.7-flash on ${runs.length} workloads\n${sw.length} can switch, ${ne.length} can't tell yet, ${ds.length} are worse.`), 'PR header ≠ runs');
  ok(pr.includes(`This PR moves the ${sw.length} workloads that can switch.`) && pr.trim().endsWith(ds.length ? 'worse than your current model)' : 'Check: passed'), 'PR moves or check line ≠ runs');
  for (const r of runs) ok(pr.includes(`| ${wOf(r)} | ${{ switch: 'switch', not_enough_evidence: 'not enough evidence', dont_switch: "don't switch" }[r.verdict]} |`), `PR row ${wOf(r)} missing or answer differs`);
  ok(pr.includes(`widened because ${snap.fdr.cells} results were compared at once`), 'PR "How this was measured" ≠ snapshot');
  return { n, errs };
}
const wl = (sc, id) => sc.workloads.find((w) => w.id === id);

/** Pinned figures that other packages quote (docs/12 §3.7, §6.2, §8.2). */
function checkPinned(data) {
  let n = 0; const errs = [], ok = (c, m) => { n++; if (!c) errs.push(`pinned: ${m}`); };
  const lc = data['live-capture.json'];
  if (lc) {
    const d = lc.dashboard, st = Object.fromEntries(d.workloads.map((s) => [s.workload_id, s])), a = lc.agreement[0], asg = lc.review_assignments[0];
    ok(lc.budget.spent_usd === 32.19 && lc.budget.monthly_usd === 600 && asg.done === 42 && asg.case_ids.length === 60 && asg.double_reviewed === 12 && a.pct === 83.3 && a.ci95_low === 55.2 && a.ci95_high === 95.3 && lc.sign_offs[0].recorded_at.startsWith('2026-12-02'), 'live-capture v2 facts ($32.19 of $600, 42 of 60, 12, 83.3% [55.2, 95.3], 2026-12-02)');
    const sb = st['service-booking'];
    ok(sb.kind === 'decided' && sb.model_id === 'qwen3.5-32b-instruct' && sb.approver === 'lead.meera' && sb.decided_on === '2026-12-02' && Math.round(sb.monthly_now_usd - sb.monthly_model_usd) === 276 && sb.traffic_still_on_current === true, '§3.7 #7 service-booking');
    const cd = st['card-dispute'];
    ok(cd.kind === 'retiring' && cd.days_left === 55 && cd.model_id === 'claude-haiku-5-5' && cd.tag === 'best available' && cd.retires_on === '2027-01-28' && Math.round(cd.monthly_model_usd - cd.monthly_now_usd) === 128 && cd.unsettled_model_id === 'gemini-3.5-flash-lite' && Math.round(cd.unsettled_saving_usd) === 130, '§3.7 #8 card-dispute');
    const le = st['loan-eligibility'];
    ok(le.kind === 'retiring' && le.tag === 'closest option' && le.model_id === 'claude-haiku-5-5' && Math.round(le.monthly_model_usd - le.monthly_now_usd) === 236 && le.unsettled_model_id === 'gemma-4-27b-it' && Math.round(le.unsettled_saving_usd) === 433 && le.reviews_left === 18 && le.review_model_id === 'gemma-4-27b-it', '§3.7 #9 loan-eligibility');
    const k = (x) => d.workloads.filter((s) => s.kind === x).length;
    ok(d.workloads.length === 6 && k('decided') === 3 && k('retiring') === 3, '§3.7 #10 Home summary: 6 workloads, 3 decided, 3 retiring');
    ok(dollars(d.spend.now_usd) === '$1,748' && dollars(d.spend.scheduled.usd) === '$3,495' && dollars(d.spend.decided_saving_usd) === '$529' && dollars(d.spend.best_usd) === '$1,661' && dollars(d.spend.best_low_usd) === '$1,495' && dollars(d.spend.best_high_usd) === '$1,827', '§6.2 spend panel figures');
    ok(lc.live.records_today === 45049 && lc.live.bodies_today === 3767 && dollars(lc.live.next_run.estimate.usd) === '$45' && dollars(lc.budget.saved_by_early_stop_usd) === '$13', '§6.2 traffic and budget panel figures');
    ok(d.series && d.series.days[0] === '2026-11-20' && d.series.days[d.series.days.length - 1] === '2026-12-03', 'series covers 2026-11-20 … 2026-12-03');
  }
  const ob = data['onboarding.json'];
  if (ob) {
    const st = Object.fromEntries(ob.dashboard.workloads.map((s) => [s.workload_id, s.kind]));
    ok(st['refund-status'] === 'better_option' && st['chargeback-summary'] === 'needs_review' && st['merchant-faq'] === 'right_model', 'onboarding statuses (§7.3)');
    ok(ob.dashboard.series === null && ob.as_of === '2026-12-04T11:00:00Z' && ob.org.name === 'Halden Payments', 'onboarding as_of, org and series');
  }
  return { n, errs };
}

/** onboarding.json: state, account and suggestions agree with the scenario's own data. */
function checkOnboarding(sc, where, models) {
  let n = 0; const errs = [], ok = (c, m) => { n++; if (!c) errs.push(where(m)); };
  const o = sc.onboarding, acc = sc.account, snap = sc.snapshots[0];
  ok(['org', 'connect', 'workloads', 'models', 'budget', 'results', 'done'].includes(o.step), 'onboarding step');
  ok(o.org_name === sc.org.name && o.email === acc.user.email, 'onboarding org name or email ≠ account');
  const ar = o.connect.arrivals;
  ok(ar.length > 0 && ar.every((x, i) => i === 0 || (x.requests >= ar[i - 1].requests && x.at > ar[i - 1].at)) && ar[0].at === o.connect.first_request_at, 'arrivals: cumulative, in time order, from the first request');
  const hundred = ar.find((x) => x.requests >= 100);
  ok(hundred && Date.parse(hundred.at) - Date.parse(o.connect.first_request_at) <= 6 * 60_000, 'arrivals reach 100 requests within 6 minutes');
  ok(Date.parse(o.connect.first_request_at) >= Date.parse(sc.sources[0].connected_at), 'first request before the source connected');
  ok(o.workloads_found.reduce((a, x) => a + x.requests, 0) === ar[ar.length - 1].requests, 'workloads found ≠ requests at the workloads step');
  for (const x of o.workloads_found) { const c = sc.cases.find((k) => k.id === x.example_case_id); ok(!!wl(sc, x.workload_id) && c && c.bench_id === wl(sc, x.workload_id).current_bench_id, `workload found ${x.workload_id}: example case missing or on another benchmark`); }
  const base = sc.contenders.find((c) => c.role === 'baseline'), bm = models[base.model_id];
  const tin = sc.benches.reduce((a, b) => a + b.baseline_tokens.input_total, 0), tout = sc.benches.reduce((a, b) => a + b.baseline_tokens.output_total, 0);
  for (const x of o.suggestions) {
    const m = models[x.model_id]; if (!m) { ok(false, `suggestion ${x.model_id}: unknown model`); continue; }
    const est = 100 * ((tin * m.input_price_per_m + tout * m.output_price_per_m) / (tin * bm.input_price_per_m + tout * bm.output_price_per_m) - 1);
    ok(Math.abs(est - x.est_cost_delta_pct) < 0.051, `suggestion ${x.model_id}: est_cost_delta ${x.est_cost_delta_pct} ≠ list prices on the current model's tokens ${est.toFixed(1)}`);
    if (x.group === 'cheaper') ok(x.reason === `about ${Math.round(-est)}% cheaper per request at list price`, `suggestion ${x.model_id}: reason ≠ estimate`);
    if (x.group === 'newer') ok(x.reason === `released ${m.released_on}`, `suggestion ${x.model_id}: release date`);
    if (x.group === 'open_weight') ok(m.open_weight, `suggestion ${x.model_id}: not open-weight`);
    const keyed = sc.deployment.provider_keys.some((k) => k.provider === m.provider || (k.provider === 'gateway' && m.open_weight));
    ok(keyed === x.provider_key_present, `suggestion ${x.model_id}: provider_key_present ≠ provider keys`);
  }
  ok(o.suggestions.filter((x) => x.preselected).length <= 3, 'at most 3 preselected');
  const runIds = snap.runs.map((r) => r.id);
  ok(o.chosen_model_ids.every((m) => o.suggestions.some((x) => x.model_id === m && x.provider_key_present)) && JSON.stringify([...new Set(snap.runs.map((r) => r.contender_id))].sort()) === JSON.stringify([...o.chosen_model_ids].sort()), 'chosen models ≠ the run columns, or chosen without a key');
  ok(JSON.stringify(o.first_run.run_ids) === JSON.stringify(runIds) && snap.runs.every((r) => r.n <= 150) && o.first_run.estimate.calls === snap.runs.reduce((a, r) => a + sc.benches.find((b) => b.id === r.bench_id).case_count, 0), 'first run: runs, 150-case cap or estimate calls');
  ok(o.suggested_monthly_usd === sc.budget.monthly_usd, 'suggested budget ≠ budget');
  ok(acc.orgs.some((x) => x.id === acc.current_org_id && x.name === sc.org.name && x.role === 'admin') && (sc.members || []).some((m) => m.handle === acc.user.handle && m.email === acc.user.email), 'account: current org or user');
  ok(acc.usage.month === sc.budget.month && acc.usage.workloads_watched === sc.workloads.length && acc.usage.requests_captured === sc.sources.reduce((a, s) => a + s.records_ingested, 0) && acc.usage.members === (sc.members || []).length && acc.usage.testing_usd === sc.budget.spent_usd, 'account usage ≠ scenario');
  ok(acc.billing.connected === false && acc.billing.plan === null, 'billing is a stub');
  return { n, errs };
}

// ---------------------------------------------------------------- model catalogue (2026-12): models.json `models`, `catalogue`, `retirements`
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const SIZE_OF = (p) => (p < 4 ? 'tiny' : p < 15 ? 'small' : p < 40 ? 'medium' : p <= 150 ? 'large' : 'frontier');
function catalogueDiffers(m, c) {
  const out = [];
  if (m.input_price_per_m !== c.input_price_per_m || m.output_price_per_m !== c.output_price_per_m) out.push('price');
  if (m.released_on !== c.released_on) out.push('released_on');
  if (m.retires_on !== c.retires_on) out.push('retires_on');
  const sp = (s) => (s ? `${s.effective_on} ${s.input_price_per_m} ${s.output_price_per_m}` : null);
  if (sp(m.scheduled_price) !== sp(c.scheduled_price)) out.push('scheduled_price');
  if (m.context_tokens !== c.context_tokens) out.push('context_tokens');
  return out;
}
function checkCatalogue(file) {
  const errs = []; let n = 0;
  const ok = (c, msg) => { n++; if (!c) errs.push(`models.json: ${msg}`); };
  const asOf = file.as_of, cat = file.catalogue || [], ret = file.retirements || [];
  ok(ISO.test(file.catalogue_checked_on || '') && file.catalogue_checked_on <= asOf, 'catalogue_checked_on missing or after as_of');
  ok(cat.length >= 100 && ret.length >= 50, `catalogue has ${cat.length} models and ${ret.length} retirements; expected at least 100 and 50`);
  const byId = new Map();
  const url = (u) => typeof u === 'string' && u.startsWith('https://');
  for (const c of cat) {
    const w = `catalogue ${c.id}`;
    ok(!byId.has(c.id), `${w}: id repeats`); byId.set(c.id, c);
    ok(typeof c.name === 'string' && c.name && typeof c.provider === 'string' && /^[a-z0-9]+$/.test(c.provider) && typeof c.family === 'string', `${w}: name, provider or family`);
    ok(['closed', 'open_weight'].includes(c.access) && ['ga', 'preview', 'deprecated'].includes(c.status), `${w}: access or status`);
    if (c.access === 'closed') {
      ok(['flagship', 'mid', 'small', 'reasoning'].includes(c.tier) && c.size_class === null, `${w}: a closed model needs a tier and no size class`);
      ok(c.licence === 'proprietary' && c.commercial_use === null && c.self_host === null, `${w}: a closed model is proprietary, without a self-host block`);
    } else {
      const s = c.self_host;
      ok(c.tier === null && ['tiny', 'small', 'medium', 'large', 'frontier'].includes(c.size_class), `${w}: an open-weight model needs a size class and no tier`);
      ok((c.licence || c.unconfirmed.includes('licence')) && (c.commercial_use === null ? c.unconfirmed.some((u) => /licence|commercial/.test(u)) : ['yes', 'conditions', 'no'].includes(c.commercial_use)), `${w}: licence or commercial use`);
      ok(!!s && s.derived === true && s.params_b > 0, `${w}: self_host block with params`);
      if (s && s.params_b > 0) {
        ok(c.size_class === SIZE_OF(s.params_b), `${w}: size class ${c.size_class} ≠ ${SIZE_OF(s.params_b)} for ${s.params_b}B`);
        ok(s.weights_gb_4bit < s.weights_gb_fp8 && s.weights_gb_fp8 < s.weights_gb_bf16 && near(s.weights_gb_bf16, 2 * s.params_b, 0.05 * s.params_b + 1) && near(s.weights_gb_fp8, s.params_b, 0.05 * s.params_b + 1), `${w}: weights sizes do not follow params (bf16 ≈ 2×, fp8 ≈ 1×, 4-bit smaller)`);
        ok(s.min_gpu_gb_fp16 >= s.weights_gb_bf16 && s.min_gpu_gb_4bit >= s.weights_gb_4bit && s.min_gpu_gb_4bit < s.min_gpu_gb_fp16, `${w}: minimum GPU memory below the weights`);
        ok(s.active_params_b === null || (s.active_params_b > 0 && s.active_params_b <= s.params_b), `${w}: active params`);
      }
    }
    const MOD = ['text', 'image', 'audio', 'video', 'pdf'];
    ok(c.modalities_in.length > 0 && c.modalities_out.length > 0 && [...c.modalities_in, ...c.modalities_out].every((x) => MOD.includes(x)), `${w}: modalities`);
    const priced = c.input_price_per_m !== null;
    ok(priced === (c.output_price_per_m !== null) && priced === (c.price_source !== null), `${w}: input and output prices and price_source go together`);
    if (priced) {
      ok(c.input_price_per_m >= 0 && c.output_price_per_m >= 0 && ['verified', 'unconfirmed'].includes(c.price_source), `${w}: prices`);
      ok(c.price_source === 'unconfirmed' || !c.unconfirmed.some((u) => /^(input|output)_price_per_m/.test(u)), `${w}: price marked verified but listed as unconfirmed`);
      ok(c.cached_input_price_per_m === null || c.cached_input_price_per_m <= c.input_price_per_m, `${w}: cached price above input price`);
    }
    for (const h of c.hosted_prices) ok(typeof h.host === 'string' && h.input_price_per_m >= 0 && h.output_price_per_m >= 0, `${w}: hosted price`);
    ok(c.released_on === null || (ISO.test(c.released_on) && c.released_on <= asOf), `${w}: released_on`);
    ok(c.released_month === null || (/^\d{4}-\d{2}$/.test(c.released_month) && c.released_on === null), `${w}: released_month`);
    ok(c.retires_on === null || ISO.test(c.retires_on), `${w}: retires_on`);
    if (c.scheduled_price) ok(ISO.test(c.scheduled_price.effective_on) && c.scheduled_price.effective_on > asOf && priced, `${w}: scheduled price must be dated after as_of on a priced model`);
    ok(ISO.test(c.verified_on) && c.verified_on <= asOf && url(c.source_url) && c.source_urls.includes(c.source_url) && c.source_urls.every(url), `${w}: verified_on or source_url`);
    ok(Array.isArray(c.unconfirmed) && Array.isArray(c.hosted_on) && Array.isArray(c.aliases) && typeof c.indic_focus === 'boolean', `${w}: arrays`);
  }
  for (const r of ret) ok(typeof r.ids === 'string' && r.ids && typeof r.provider === 'string' && (r.retires_on === null ? !!r.retires_note || r.replacement : ISO.test(r.retires_on)) && url(r.source_url), `retirement ${r.ids}: ids, date or source`);
  // the demo entries: unchanged figures (asserted through contenders above), plus a link to the real model or demo_only
  for (const m of file.models || []) {
    const w = `model ${m.id}`;
    ok(m.access === (m.open_weight ? 'open_weight' : 'closed') && typeof m.demo_only === 'boolean' && ISO.test(m.verified_on || ''), `${w}: access, demo_only or verified_on`);
    ok(m.open_weight ? m.tier === null && ['tiny', 'small', 'medium', 'large', 'frontier'].includes(m.size_class) : m.size_class === null && ['flagship', 'mid', 'small', 'reasoning'].includes(m.tier), `${w}: tier or size class`);
    if (m.demo_only) ok(m.catalogue_id === null && !byId.has(m.id) && m.source_url === null && m.differs_from_catalogue.length === 0, `${w}: demo_only needs no catalogue link, an id that is not real and no source`);
    else {
      const c = byId.get(m.catalogue_id);
      ok(!!c && c.access === m.access && m.source_url === c.source_url, `${w}: catalogue_id ${m.catalogue_id} missing, other access, or source differs`);
      if (c) ok(JSON.stringify(m.differs_from_catalogue) === JSON.stringify(catalogueDiffers(m, c)), `${w}: differs_from_catalogue ${JSON.stringify(m.differs_from_catalogue)} ≠ ${JSON.stringify(catalogueDiffers(m, c))}`);
    }
  }
  const count = (f) => cat.filter(f).length;
  return { n, errs, summary: `${count((c) => c.access === 'closed')} closed, ${count((c) => c.access === 'open_weight')} open weight, ${ret.length} retirements, ${(file.models || []).filter((m) => m.demo_only).length} demo-only` };
}

// ---------------------------------------------------------------- v4 (docs/13 §3.3, §6.1): shape and internal consistency of the optional fields
const V4_SOURCE_KINDS = ['file', 'otlp', 'sdk-init', 'litellm-callback', 'bedrock-logs', 'vertex-logs', 'langfuse', 'langsmith', 'braintrust', 'helicone', 'openrouter-broadcast', 'cloudflare-logpush', 'azure-apim', 'openai-stored'];
const V4_PROVIDERS = ['openai', 'google', 'anthropic', 'openrouter', 'fireworks', 'together', 'baseten', 'self_hosted', 'aws_bedrock', 'gcp_vertex', 'azure_foundry'];   // 'alibaba' stays in the type, unused
const V4_COMMITS = ['aws_edp', 'azure_macc', 'gcp_cud', 'none'];
const V4_HINTS = ['batch_api', 'prompt_caching', 'tokenizer_tax', 'ptu_underutilized'];
const V4_VERIFY = ['verified', 'prediction_missed', 'pending'];
/** docs/12 §2.1 "never" words, method words, and the engineering terms docs/13 §6.3 replaces. Whole word, case-insensitive. */
const V4_BANNED = ['baseline', 'contender', 'contenders', 'candidate', 'bench', 'margin', 'interval', 'noise floor', 'strata', 'stratum', 'least bad', 'eval budget',
  'drift', 'freshness', 'verdict', 'matrix', 'cell', 'snapshot', 'label', 'labels', 'rubric', 'curation', 'sign-off', 'bodies', 'fingerprint', 'replay', 'records',
  'calibration', 'calibrated', 'confidence', 'non-inferior', 'p-value', 'TTFT', 'p50', 'p95', 'p99', 'SLO', 'SLOs', 'tokenizer', 'tokenizer tax', 'PTU', 'PTUs', 'TPM', 'RPM', 'EDP', 'MACC', 'CUD'];
const v4Banned = (t) => V4_BANNED.filter((w) => new RegExp(`(?<![A-Za-z0-9_-])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')}(?![A-Za-z0-9_-])`, 'i').test(t));
const r10 = (x) => Math.round(x / 10) * 10;
const usd0 = (x) => '$' + Math.round(x).toLocaleString('en-US');
function checkV4(data) {
  let n = 0; const errs = [], seen = { exceeds: 0, tight: 0, slowSwitch: 0, notInteractive: 0, verified: 0, missed: 0, family: 0, hints: new Set() };
  for (const [f, sc] of Object.entries(data)) {
    if (f === 'models.json') continue;
    const ok = (c, m) => { n++; if (!c) errs.push(`v4 ${f}: ${m}`); };
    const plain = (t, what) => { ok(typeof t === 'string' && t.length > 0, `${what}: empty`); const b = v4Banned(t || ''); ok(!b.length, `${what}: not plain (${b.join(', ')}): ${t}`); };
    const wl = Object.fromEntries(sc.workloads.map((w) => [w.id, w])), benches = Object.fromEntries(sc.benches.map((b) => [b.id, b])), cons = Object.fromEntries(sc.contenders.map((c) => [c.id, c]));
    const last = sc.snapshots[sc.snapshots.length - 1];
    // org and deployment
    const o = sc.org;
    if (o.region !== undefined) ok(['us', 'eu'].includes(o.region) && sc.deployment?.mode === 'cloud' && sc.deployment.region === o.region, 'org.region: us|eu, Cloud only, same as deployment.region');
    if (o.sign_in_methods !== undefined) ok(Array.isArray(o.sign_in_methods) && o.sign_in_methods.length > 0 && o.sign_in_methods.every((m) => ['email_link', 'google', 'github', 'saml_sso'].includes(m)), 'org.sign_in_methods');
    if (o.plan_tier !== undefined) ok(['free', 'team', 'enterprise'].includes(o.plan_tier), 'org.plan_tier');
    if (sc.deployment) ok(['cloud', 'self_hosted', 'hybrid_vpc'].includes(sc.deployment.mode), 'deployment.mode');
    for (const s of sc.sources) ok(V4_SOURCE_KINDS.includes(s.kind), `source ${s.id}: kind ${s.kind}`);
    for (const c of sc.contenders) {
      ok(V4_PROVIDERS.includes(c.provider), `contender ${c.id}: provider ${c.provider}`);
      if (c.endpoint.startsWith('vllm')) ok(c.provider === 'self_hosted', `contender ${c.id}: a vLLM endpoint is self_hosted`);
    }
    // capture
    const cap = sc.capture;
    if (cap && cap.max_bodies_per_workload_per_day !== undefined) {
      ok(Number.isInteger(cap.max_bodies_per_workload_per_day) && cap.max_bodies_per_workload_per_day > 0 && typeof cap.edge_sampling === 'boolean' && Number.isInteger(cap.max_body_bytes) && cap.max_body_bytes > 0, 'capture: daily cap, edge_sampling, max_body_bytes');
      for (const lw of sc.live?.workloads || []) ok(lw.bodies_today <= cap.max_bodies_per_workload_per_day, `capture: ${lw.workload_id} kept ${lw.bodies_today} today, over the daily cap`);
    }
    // workloads
    for (const w of sc.workloads) {
      if (w.interactive === undefined) continue;
      ok(typeof w.interactive === 'boolean' && typeof w.streaming === 'boolean', `${w.id}: interactive and streaming`);
      if (!w.interactive) seen.notInteractive++;
      for (const k of ['latency_slo_ttft_ms', 'latency_slo_total_ms']) ok(w[k] === null || (Number.isInteger(w[k]) && w[k] > 0), `${w.id}: ${k}`);
      if (w.latency_slo_ttft_ms != null) ok(w.streaming, `${w.id}: a first-word speed limit needs a streaming workload`);
      const bl = w.baseline_latency;
      ok(!!bl && Number.isInteger(bl.total_p95_ms) && bl.total_p95_ms > 0 && (w.streaming ? Number.isInteger(bl.ttft_p95_ms) && bl.ttft_p95_ms < bl.total_p95_ms : bl.ttft_p95_ms === null), `${w.id}: baseline_latency shape`);
      if (bl) ok((w.latency_slo_ttft_ms == null || bl.ttft_p95_ms <= w.latency_slo_ttft_ms) && (w.latency_slo_total_ms == null || bl.total_p95_ms <= w.latency_slo_total_ms), `${w.id}: the current model is over its own speed limit`);
      if (w.calibration_family) ok((sc.calibration_families || []).some((c) => c.id === w.calibration_family && c.workload_ids.includes(w.id)), `${w.id}: calibration_family ${w.calibration_family} unknown`);
    }
    for (const fam of sc.calibration_families || []) {
      seen.family++;
      plain(fam.name, `family ${fam.id} name`);
      const direct = (id) => last.bench_states.find((b) => b.bench_id === wl[id]?.current_bench_id)?.label_count;
      ok(fam.workload_ids.length >= 2 && fam.workload_ids.every((id) => wl[id]?.calibration_family === fam.id), `family ${fam.id}: at least two workloads that point back to it`);
      ok(fam.by_workload.length === fam.workload_ids.length && fam.by_workload.every((x) => x.direct_reviews === direct(x.workload_id)
        && x.pooled_reviews === fam.workload_ids.filter((y) => y !== x.workload_id).reduce((a, y) => a + direct(y), 0)), `family ${fam.id}: direct reviews ≠ label counts, or pooled ≠ the other workloads' reviews`);
    }
    // runs
    for (const s of sc.snapshots) {
      const cp = s.cost_projection;
      for (const r of s.runs) {
        if (r.latency === undefined) continue;
        const b = benches[r.bench_id], w = wl[b.workload_id], L = r.latency, q = r.quota_check, c = cons[r.contender_id];
        ok(L.total_p50_ms === r.latency_ms.p50 && L.total_p95_ms === r.latency_ms.p95, `${r.id}: latency totals ≠ latency_ms`);
        ok(w.streaming ? Number.isInteger(L.ttft_p50_ms) && L.ttft_p50_ms <= L.ttft_p95_ms && Number.isInteger(L.tps_p50) && Number.isInteger(L.delta_ttft_p95_ms) : L.ttft_p50_ms === null && L.ttft_p95_ms === null && L.tps_p50 === null && L.delta_ttft_p95_ms === null, `${r.id}: first-word time only on streaming workloads`);
        if (b.id === w.current_bench_id) ok(L.delta_total_p95_ms === L.total_p95_ms - w.baseline_latency.total_p95_ms && (!w.streaming || L.delta_ttft_p95_ms === L.ttft_p95_ms - w.baseline_latency.ttft_p95_ms), `${r.id}: speed change ≠ run − current model`);
        const over = (w.latency_slo_ttft_ms != null && L.ttft_p95_ms != null && L.ttft_p95_ms > w.latency_slo_ttft_ms) || (w.latency_slo_total_ms != null && L.total_p95_ms > w.latency_slo_total_ms);
        ok(L.exceeds_slo === over, `${r.id}: exceeds_slo ≠ speed limit`);
        if (over && r.verdict === 'switch') seen.slowSwitch++;
        ok(!!q && Number.isInteger(q.peak_tpm) && q.peak_tpm > 0 && (q.endpoint_tpm_limit === null || q.endpoint_tpm_limit > 0), `${r.id}: quota_check shape`);
        if (q) {
          ok(q.status === (q.endpoint_tpm_limit === null ? 'ok' : q.peak_tpm > q.endpoint_tpm_limit ? 'exceeds' : q.peak_tpm > 0.7 * q.endpoint_tpm_limit ? 'tight' : 'ok'), `${r.id}: quota status ≠ peak vs limit`);
          if (c.provider === 'self_hosted') ok(q.endpoint_tpm_limit === null, `${r.id}: a self-hosted endpoint has no provider limit`);
          if (q.status === 'exceeds') seen.exceeds++; if (q.status === 'tight') seen.tight++;
        }
        const approx = (r.tokens.output_total / r.n) / (b.baseline_tokens.output_total / b.case_count);
        ok(typeof r.token_ratio_vs_baseline === 'number' && Math.abs(r.token_ratio_vs_baseline / approx - 1) < 0.15, `${r.id}: token_ratio_vs_baseline ${r.token_ratio_vs_baseline} far from output tokens per case ratio ${approx.toFixed(2)}`);
        ok(['third_family', 'open_weight', 'cloud_trial'].includes(r.judge_tier), `${r.id}: judge_tier`);
      }
      // the cheapest proven plan never moves a workload to a model over its speed limit or rate limit
      for (const bw of cp.by_workload) {
        const w = wl[bw.workload_id], r = bw.recommended_contender_id && s.runs.find((x) => x.bench_id === w.current_bench_id && x.contender_id === bw.recommended_contender_id);
        if (r && r.latency) ok(!r.latency.exceeds_slo && r.quota_check.status !== 'exceeds', `${bw.workload_id}: recommended ${r.contender_id} is over the speed limit or the rate limit`);
      }
      if (cp.cloud_commits !== undefined) ok(cp.cloud_commits.length > 0 && cp.cloud_commits.every((x) => V4_COMMITS.includes(x)) && (!cp.cloud_commits.includes('none') || cp.cloud_commits.length === 1), `${s.id}: cloud_commits`);
      for (const h of cp.optimizations || []) {
        seen.hints.add(h.kind);
        ok(V4_HINTS.includes(h.kind) && h.workload_ids.length > 0 && h.workload_ids.every((id) => cp.by_workload.some((b) => b.workload_id === id)), `${s.id}: hint ${h.kind} kind or workloads`);
        ok(h.kind === 'tokenizer_tax' ? h.estimated_monthly_saving_usd === null : Number.isFinite(h.estimated_monthly_saving_usd) && h.estimated_monthly_saving_usd > 0, `${s.id}: hint ${h.kind} saving`);
        plain(h.summary, `${s.id}: hint ${h.kind}`);
        if (h.estimated_monthly_saving_usd) ok(h.summary.includes(usd0(h.estimated_monthly_saving_usd)), `${s.id}: hint ${h.kind} summary does not state ${usd0(h.estimated_monthly_saving_usd)}`);
        if (h.kind === 'batch_api') ok(h.workload_ids.every((id) => wl[id].interactive === false) && h.estimated_monthly_saving_usd === r10(h.workload_ids.reduce((a, id) => a + cp.by_workload.find((b) => b.workload_id === id).baseline_monthly_usd * 0.5, 0)), `${s.id}: batch hint ≠ half of the non-interactive workloads' spend`);
        if (h.kind === 'tokenizer_tax') { const r = s.runs.find((x) => benches[x.bench_id].workload_id === h.workload_ids[0] && h.summary.includes(`${x.contender_id} uses ${x.token_ratio_vs_baseline.toFixed(1)}×`)); ok(!!r, `${s.id}: token count hint names no run's ratio`); }
      }
    }
    // post-switch checks
    for (const so of sc.sign_offs || []) {
      const vs = so.moves.map((m) => m.verification).filter(Boolean);
      if (!so.verification && !vs.length) continue;
      const inWin = (t) => t >= so.recorded_at && t <= sc.as_of;
      for (const v of [so.verification, ...vs]) {
        ok(!!v && V4_VERIFY.includes(v.status) && (v.status === 'pending' ? v.checked_at === null || inWin(v.checked_at) : typeof v.checked_at === 'string' && inWin(v.checked_at)), `${so.id}: verification status or checked_at`);
        if (v) plain(v.summary, `${so.id}: verification`);
      }
      ok(vs.length === so.moves.length, `${so.id}: every move has a verification`);
      const k = (st) => vs.filter((v) => v.status === st).length;
      seen.verified += k('verified'); seen.missed += k('prediction_missed');
      ok(so.verification?.status === (k('prediction_missed') ? 'prediction_missed' : k('pending') === vs.length ? 'pending' : 'verified'), `${so.id}: roll-up status ≠ moves`);
    }
  }
  const okAll = (c, m) => { n++; if (!c) errs.push(`v4 coverage: ${m}`); };
  okAll(seen.exceeds >= 1 && seen.tight >= 1, 'a rate-limit check that exceeds and one that is tight');
  okAll(seen.slowSwitch >= 1, 'a switch that is over its speed limit');
  okAll(seen.notInteractive >= 2, 'at least two non-interactive workloads');
  okAll(seen.verified >= 1 && seen.missed >= 1, "a 'verified' and a 'prediction_missed' post-switch check");
  okAll(seen.family >= 1, 'a calibration family');
  okAll(V4_HINTS.every((k) => seen.hints.has(k)), `every cost hint kind (${[...seen.hints].join(', ')})`);
  const models = data['models.json']?.models || [];
  for (const m of models) okAll(V4_PROVIDERS.includes(m.provider), `demo model ${m.id}: provider ${m.provider}`);
  return { n, errs };
}

const sha256 = (x) => crypto.createHash('sha256').update(x).digest('hex');
const litellmModel = (c) => (c.endpoint.startsWith('vllm') ? `hosted_vllm/${c.model_id}` : c.provider === 'anthropic' ? `anthropic/${c.model_id}` : `gemini/${c.model_id}`);
const litellmDiff = (moves, contenders) => moves.map((m) => [`   - model_name: ${m.workload_id}`, '     litellm_params:', `-      model: ${litellmModel(contenders[m.from_contender_id])}`, `+      model: ${litellmModel(contenders[m.to_contender_id])}`].join('\n')).join('\n') + '\n';

// standalone: node fixtures/check.mjs [dataDir]
if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2] || path.join(path.dirname(new URL(import.meta.url).pathname), 'data');
  let ok = false; try { ok = check(dir); } catch (e) { console.log(`CHECK FAILED: ${e.stack}`); }
  process.exit(ok ? 0 : 1);
}
