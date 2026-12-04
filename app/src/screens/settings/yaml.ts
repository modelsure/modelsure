// Renders the modelsure.yaml that matches what the app shows. Only keys from the configuration reference
// (docs/config/modelsure-yaml); values come from the data, never invented. Secrets are named, never written.
import type { Contender, EvalBudget, Watch, Workload } from '@fixtures/types';

export interface Endpoint { name: string; kind: Contender['endpoint_kind']; contenders: Contender[] }

/** Contenders grouped by the endpoint they are called on, baseline's endpoint first. */
export function endpointsOf(contenders: Contender[]): Endpoint[] {
  const m = new Map<string, Endpoint>();
  const ordered = [...contenders].sort((a, b) => (a.role === b.role ? 0 : a.role === 'baseline' ? -1 : 1));
  for (const c of ordered) {
    const key = `${c.endpoint_kind}|${c.endpoint}`;
    let e = m.get(key);
    if (!e) { e = { name: c.endpoint, kind: c.endpoint_kind, contenders: [] }; m.set(key, e); }
    e.contenders.push(c);
  }
  return [...m.values()];
}

/** A short endpoint name for YAML: the first label of the host, e.g. `litellm-proxy`. */
export function endpointKey(e: Endpoint): string {
  const host = e.name.split(/[\s/]/)[0] ?? e.name;
  const first = host.split('.')[0] ?? host;
  return first.replace(/[^a-z0-9-]/gi, '-').toLowerCase() || 'default';
}

function q(s: string): string {
  return /^[\w.@/-]+$/.test(s) ? s : JSON.stringify(s);
}

export interface YamlInput {
  contenders: Contender[];
  workloads: Workload[];
  watches: Watch[];
  feedEnabled: boolean;
  margins: { normal: number | null; critical: number | null };
  /** Written only when a monthly budget is set (budget.* keys, spec §5.3). */
  budget?: Pick<EvalBudget, 'monthly_usd' | 'max_run_usd' | 'allocation' | 'early_stop' | 'workloads'>;
}

export function renderYaml(i: YamlInput): string {
  const eps = endpointsOf(i.contenders);
  const out: string[] = [];
  out.push('endpoints:');
  for (const e of eps) {
    out.push(`  - name: ${q(endpointKey(e))}`);
    out.push(`    kind: ${e.kind}`);
    // A host goes in base_url; a cloud runtime and region (Bedrock, Vertex) use the provider's credential chain.
    if (/\s/.test(e.name)) out.push(`    # ${e.name}: credentials from the provider's standard chain`);
    else out.push(`    base_url: ${q(e.name)}`);
  }

  const named = i.contenders.filter((c) => c.role === 'contender');
  if (named.length) {
    out.push('', 'contenders:');
    for (const c of named) {
      const ep = eps.find((e) => e.contenders.includes(c));
      out.push(`  ${q(c.id)}:`);
      out.push(`    model: ${q(c.model_id)}`);
      if (ep) out.push(`    endpoint: ${q(endpointKey(ep))}`);
      out.push(`    temperature: ${c.settings.temperature}`);
      out.push(`    max_output_tokens: ${c.settings.max_output_tokens}`);
      if (c.settings.reasoning_effort) out.push(`    reasoning_effort: ${c.settings.reasoning_effort}`);
    }
  }

  const critical = i.workloads.filter((w) => w.critical);
  if (critical.length) {
    out.push('', 'workloads:');
    for (const w of critical) out.push(`  ${q(w.id)}:`, '    critical: true');
  }

  if (i.margins.normal !== null || i.margins.critical !== null) {
    out.push('', 'stats:');
    if (i.margins.normal !== null) out.push(`  margin_pts: ${i.margins.normal}`);
    if (i.margins.critical !== null) out.push(`  critical_margin_pts: ${i.margins.critical}`);
  }

  if (i.budget && i.budget.monthly_usd !== null) {
    const b = i.budget;
    out.push('', 'budget:', `  monthly_usd: ${b.monthly_usd}`, `  max_run_usd: ${b.max_run_usd}`, `  allocation: ${b.allocation}`, `  early_stop: ${b.early_stop}`);
    const pins = b.workloads.filter((w) => w.pinned);
    if (pins.length) {
      out.push('  workloads:');
      for (const w of pins) out.push(`    ${q(w.workload_id)}:`, `      monthly_usd: ${w.allocated_usd}`);
    }
  }

  out.push('', 'feed:', `  enabled: ${i.feedEnabled ? 'true' : 'false'}`);

  const slack = i.watches.some((w) => w.channels.some((c) => c.startsWith('slack:')));
  const github = i.watches.some((w) => w.channels.some((c) => c.startsWith('github:')));
  if (slack || github) {
    out.push('', 'notify:');
    if (slack) out.push('  slack:', '    webhook_env: MODELSURE_SLACK_WEBHOOK');
    if (github) out.push('  github:', '    token_env: GITHUB_TOKEN');
  }
  return `${out.join('\n')}\n`;
}

/** `slack:#cx-bots-models` → { kind: 'Slack', target: '#cx-bots-models' }. */
export function channelParts(ch: string): { kind: string; target: string } {
  const i = ch.indexOf(':');
  const k = i === -1 ? '' : ch.slice(0, i);
  const target = i === -1 ? ch : ch.slice(i + 1);
  const kind = k === 'slack' ? 'Slack' : k === 'github' ? 'GitHub pull requests' : k || 'channel';
  return { kind, target };
}
