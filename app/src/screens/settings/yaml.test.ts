import { describe, expect, it } from 'vitest';
import type { Contender, Watch, Workload } from '@fixtures/types';
import { channelParts, endpointKey, endpointsOf, renderYaml } from './yaml';

const c = (id: string, role: Contender['role'], endpoint: string, kind: Contender['endpoint_kind'], effort?: 'low'): Contender => ({
  id, role, label: id, model_id: id.split('@')[0]!, provider: 'openai', endpoint_kind: kind, endpoint,
  settings: { temperature: 0, max_output_tokens: 1024, ...(effort ? { reasoning_effort: effort } : {}) },
  prompt_version: 'p', input_price_per_m: 1, output_price_per_m: 1, price_source: 'illustrative',
});

describe('modelsure.yaml', () => {
  const contenders = [
    c('gemini-3.5-flash-lite', 'contender', 'litellm-proxy.halden.internal', 'openai-compatible'),
    c('gemini-3.6-flash', 'baseline', 'litellm-proxy.halden.internal', 'openai-compatible'),
    c('gpt-5.4@low', 'contender', 'api.openai.com', 'openai', 'low'),
    c('claude-haiku-5-5@bedrock', 'contender', 'bedrock-runtime ap-south-1', 'bedrock-converse'),
  ];
  it('groups contenders by endpoint, baseline first', () => {
    const eps = endpointsOf(contenders);
    expect(eps.map((e) => endpointKey(e))).toEqual(['litellm-proxy', 'api', 'bedrock-runtime']);
    expect(eps[0]!.contenders.map((x) => x.id)).toEqual(['gemini-3.6-flash', 'gemini-3.5-flash-lite']);
  });
  it('renders only documented keys and names secrets by variable', () => {
    const watches = [{ channels: ['slack:#cx-bots-models', 'github:halden/cx'] }] as Watch[];
    const workloads = [{ id: 'loan-eligibility', critical: true }] as Workload[];
    const y = renderYaml({ contenders, workloads, watches, feedEnabled: false, margins: { normal: 5, critical: 2 } });
    expect(y).toContain('  - name: litellm-proxy\n    kind: openai-compatible\n    base_url: litellm-proxy.halden.internal');
    expect(y).toContain('  gpt-5.4@low:\n    model: gpt-5.4\n    endpoint: api\n    temperature: 0\n    max_output_tokens: 1024\n    reasoning_effort: low');
    expect(y).not.toContain('base_url: bedrock-runtime');
    expect(y).toContain('workloads:\n  loan-eligibility:\n    critical: true');
    expect(y).toContain('stats:\n  margin_pts: 5\n  critical_margin_pts: 2');
    expect(y).toContain('feed:\n  enabled: false');
    expect(y).toContain('webhook_env: MODELSURE_SLACK_WEBHOOK');
    expect(y).toContain('token_env: GITHUB_TOKEN');
    expect(y).not.toMatch(/gemini-3\.6-flash:\n/);
  });
  it('splits channels', () => {
    expect(channelParts('slack:#llm-models')).toEqual({ kind: 'Slack', target: '#llm-models' });
    expect(channelParts('github:halden/api').kind).toBe('GitHub pull requests');
  });
});
