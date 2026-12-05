// Text of the config change (LiteLLM config or a patch) for one plan, as `modelsure export` prints it. ModelSure produces diffs; it never applies them.
import type { Contender, Workload } from '@fixtures/types';
import type { Assignment, Plan } from './plans';
import { fmtDate, fmtMoney } from './format';

/** LiteLLM `model` string for a contender, from its endpoint kind. */
export function litellmModel(c: Contender): string {
  const m = c.model_id;
  if (c.endpoint_kind === 'vertex') return `vertex_ai/${m}`;
  if (c.endpoint_kind === 'bedrock-converse') return `bedrock/converse/${m}`;
  if (selfHosted(c)) return `hosted_vllm/${m}`;
  switch (c.provider) {
    case 'google': return `gemini/${m}`;
    case 'anthropic': return `anthropic/${m}`;
    case 'openai': return `openai/${m}`;
    case 'alibaba': return `hosted_vllm/${m}`;
    case 'aws_bedrock': return `bedrock/converse/${m}`;
    case 'gcp_vertex': return `vertex_ai/${m}`;
    case 'azure_foundry': return `azure_ai/${m}`;
    case 'openrouter': return `openrouter/${m}`;
    case 'fireworks': return `fireworks_ai/${m}`;
    case 'together': return `together_ai/${m}`;
    case 'baseten': return `baseten/${m}`;
    case 'self_hosted': return `hosted_vllm/${m}`;
  }
}

/** Open-weight models served from the team's own vLLM pool need an api_base in LiteLLM. */
function selfHosted(c: Contender): boolean {
  return c.endpoint_kind === 'openai-compatible' && /vllm/i.test(c.endpoint);
}

function apiBase(c: Contender): string | null {
  return selfHosted(c) || c.provider === 'alibaba' ? c.endpoint : null;
}

export interface DiffInput {
  plan: Plan;
  assignments: Assignment[];
  workloads: Workload[];
  contenders: Contender[];
  asOf: string;
  format: 'litellm' | 'patch';
}

/**
 * Moves only the workloads the plan moves. Order: largest monthly saving first, critical (regulated)
 * workloads last, so a reviewer can merge from the top and stop.
 */
export function buildDiff({ plan, assignments, workloads, contenders, asOf, format }: DiffInput): string {
  const W = new Map(workloads.map((w) => [w.id, w]));
  const C = new Map(contenders.map((c) => [c.id, c]));
  const rows = assignments
    .filter((a) => a.moved)
    .map((a) => {
      const w = W.get(a.workloadId);
      const from = w ? C.get(w.baseline_contender_id) : undefined;
      const to = C.get(a.contenderId);
      const saving = (w?.monthly_cost_usd ?? 0) - a.monthlyUsd;
      return { a, w, from, to, saving };
    })
    .filter((r): r is typeof r & { w: Workload; from: Contender; to: Contender } => !!r.w && !!r.from && !!r.to)
    .sort((x, y) => Number(x.w.critical) - Number(y.w.critical) || y.saving - x.saving || x.w.id.localeCompare(y.w.id));

  const head = [
    `# ModelSure export (${format}), plan ${plan.id}`,
    `# ${plan.label}`,
    `# ${rows.length} of ${workloads.length} workloads move · projected ${fmtMoney(plan.monthly_usd)} per month · prices as of ${fmtDate(asOf)}`,
    '# ModelSure does not apply this change. Review it and merge it in your own repository.',
  ];
  if (!rows.length) return [...head, '# No workload moves under this plan.', ''].join('\n');

  if (format === 'litellm') {
    const out = [...head, '--- a/config.yaml', '+++ b/config.yaml'];
    for (const { w, from, to } of rows) {
      out.push(`@@ model_list: ${w.id}${w.critical ? ' (strict, allowed drop 2)' : ''} @@`);
      out.push(`   - model_name: ${w.id}`);
      out.push('     litellm_params:');
      out.push(`-      model: ${litellmModel(from)}`);
      out.push(`+      model: ${litellmModel(to)}`);
      const a = apiBase(from);
      const b = apiBase(to);
      if (a !== b) {
        if (a) out.push(`-      api_base: ${a}`);
        if (b) out.push(`+      api_base: ${b}`);
      } else if (a) {
        out.push(`       api_base: ${a}`);
      }
    }
    return `${out.join('\n')}\n`;
  }

  const out = [...head, '# One hunk per workload: replace the model string where the workload calls it.'];
  for (const { w, from, to } of rows) {
    out.push(`--- a/${w.id}`, `+++ b/${w.id}`, `@@ ${w.id}${w.critical ? ' (strict, allowed drop 2)' : ''} @@`);
    out.push(`-    model="${from.model_id}",`);
    out.push(`+    model="${to.model_id}",`);
    if (from.settings.reasoning_effort !== to.settings.reasoning_effort && to.settings.reasoning_effort) {
      out.push(`+    reasoning_effort="${to.settings.reasoning_effort}",`);
    }
  }
  return `${out.join('\n')}\n`;
}
