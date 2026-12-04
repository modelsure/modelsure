// The config change for a recorded decision, in the formats of docs/13 §2.5. LiteLLM is the real diff; the others
// are small templates built only from the decision's model ids, marked as templates, never applied by ModelSure.
// A format with no honest template yet is listed as "coming" and produces no text.
import type { Contender, SignOff } from '@fixtures/types';
import { litellmModel } from './litellmDiff';
import { fmtDate } from './format';

export type ExportFormat =
  | 'litellm' | 'terraform-bedrock' | 'terraform-vertex' | 'bicep-azure' | 'openrouter' | 'kong' | 'bifrost' | 'github-pr';

export interface ExportFormatInfo { id: ExportFormat; label: string; file: string; status: 'ready' | 'template' | 'coming' }

export const EXPORT_FORMATS: readonly ExportFormatInfo[] = [
  { id: 'litellm', label: 'LiteLLM config', file: 'config.yaml', status: 'ready' },
  { id: 'terraform-bedrock', label: 'Terraform for Bedrock', file: 'bedrock.tf', status: 'template' },
  { id: 'terraform-vertex', label: 'Terraform for Vertex AI', file: 'vertex.tf', status: 'coming' },
  { id: 'bicep-azure', label: 'Bicep for Azure', file: 'deployments.bicep', status: 'template' },
  { id: 'openrouter', label: 'OpenRouter', file: 'openrouter.json', status: 'template' },
  { id: 'kong', label: 'Kong AI Gateway', file: 'kong.yaml', status: 'template' },
  { id: 'bifrost', label: 'Bifrost', file: 'bifrost.json', status: 'coming' },
  { id: 'github-pr', label: 'GitHub pull request', file: 'pull-request.md', status: 'template' },
];

export interface DecisionExportInput {
  signOff: SignOff;
  contenders: Contender[];
  /** Plain "why" per workload for the pull request text (lib/plain summaries); optional. */
  why?: (workloadId: string, toContenderId: string) => string | null;
}

const slug = (s: string) => s.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '').toLowerCase();

const TEMPLATE_NOTE = (tool: string) => [
  `# Template from ModelSure recorded decision. ModelSure does not apply it.`,
  `# Check resource names and the ${tool} model id against your own configuration before you merge.`,
];

/** Text of one format, or null for a format marked "coming". */
export function decisionExport(format: ExportFormat, { signOff, contenders, why }: DecisionExportInput): string | null {
  const C = new Map(contenders.map((c) => [c.id, c]));
  const moves = signOff.moves.map((m) => ({ ...m, from: C.get(m.from_contender_id), to: C.get(m.to_contender_id) }));
  const id = (c: Contender | undefined, fallback: string) => c?.model_id ?? fallback;
  const head = `decision ${signOff.id}, recorded by ${signOff.approver} on ${fmtDate(signOff.recorded_at)}`;

  switch (format) {
    case 'litellm': {
      const out = [`# ModelSure ${head}`, '# ModelSure does not apply this change. Review it and merge it in your own repository.', '--- a/config.yaml', '+++ b/config.yaml'];
      for (const m of moves) {
        if (!m.from || !m.to) continue;
        out.push(`@@ model_list: ${m.workload_id} @@`, `   - model_name: ${m.workload_id}`, '     litellm_params:',
          `-      model: ${litellmModel(m.from)}`, `+      model: ${litellmModel(m.to)}`);
      }
      return `${out.join('\n')}\n`;
    }
    case 'terraform-bedrock': {
      const out = [`# ModelSure ${head}`, ...TEMPLATE_NOTE('Bedrock'), 'variable "region" { type = string }', ''];
      for (const m of moves) {
        out.push(`# ${m.workload_id}: ${id(m.from, m.from_contender_id)} -> ${id(m.to, m.to_contender_id)}`,
          `resource "aws_bedrock_inference_profile" "${slug(m.workload_id)}" {`,
          `  name = "${m.workload_id}"`,
          '  model_source {',
          `    copy_from = "arn:aws:bedrock:\${var.region}::foundation-model/${id(m.to, m.to_contender_id)}"`,
          '  }',
          '}', '');
      }
      return out.join('\n');
    }
    case 'bicep-azure': {
      const out = [`// ModelSure ${head}`, '// Template. ModelSure does not apply it. Check the model name, version and SKU before you deploy.',
        'param accountName string', '', "resource account 'Microsoft.CognitiveServices/accounts@2024-10-01' existing = {", '  name: accountName', '}', ''];
      for (const m of moves) {
        out.push(`// ${m.workload_id}: ${id(m.from, m.from_contender_id)} -> ${id(m.to, m.to_contender_id)}`,
          `resource ${slug(m.workload_id)} 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {`,
          '  parent: account',
          `  name: '${m.workload_id}'`,
          "  sku: { name: 'GlobalStandard', capacity: 1 }",
          `  properties: { model: { format: 'OpenAI', name: '${id(m.to, m.to_contender_id)}' } }`,
          '}', '');
      }
      return out.join('\n');
    }
    case 'openrouter': {
      const routes = Object.fromEntries(moves.map((m) => [m.workload_id, { model: `${m.to?.provider ?? 'provider'}/${id(m.to, m.to_contender_id)}`, was: id(m.from, m.from_contender_id) }]));
      return `${JSON.stringify({ _note: `Template from ModelSure ${head}. Check each OpenRouter model id before use.`, routes }, null, 2)}\n`;
    }
    case 'kong': {
      const out = [`# ModelSure ${head}`, ...TEMPLATE_NOTE('Kong ai-proxy'), 'plugins:'];
      for (const m of moves) {
        out.push(`  # ${m.workload_id}: was ${id(m.from, m.from_contender_id)}`, '  - name: ai-proxy', `    route: ${m.workload_id}`, '    config:',
          '      route_type: llm/v1/chat', '      model:', `        provider: ${m.to?.provider ?? 'provider'}`, `        name: ${id(m.to, m.to_contender_id)}`);
      }
      return `${out.join('\n')}\n`;
    }
    case 'github-pr': {
      const out = [`### ModelSure · ${moves.length === 1 ? '1 workload moves' : `${moves.length} workloads move`}`, '',
        `Recorded by ${signOff.approver} on ${fmtDate(signOff.recorded_at)}. Compared with your current model on your own traffic.`, '',
        '| workload | from | to | why |', '|---|---|---|---|'];
      for (const m of moves) {
        out.push(`| ${m.workload_id} | ${id(m.from, m.from_contender_id)} | ${id(m.to, m.to_contender_id)} | ${why?.(m.workload_id, m.to_contender_id) ?? ''} |`);
      }
      out.push('', '<details><summary>Show the numbers</summary>', '', `Config change hash (SHA-256): \`${signOff.diff_sha256}\``,
        signOff.note ? `\nNote: ${signOff.note}` : '', '', '</details>', '',
        '<!-- Template: paste as the pull request description with your config change. ModelSure does not open the pull request. -->', '');
      return out.join('\n');
    }
    case 'terraform-vertex':
    case 'bifrost':
      return null;
  }
}
