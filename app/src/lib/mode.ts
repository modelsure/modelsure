import type { Deployment } from '@fixtures/types';

/** `Cloud · Halden Group` or `Self-hosted · 0.4.0`, as plain text. */
export function modeLabelText(deployment: Pick<Deployment, 'mode' | 'version'>, orgName: string): string {
  return deployment.mode === 'cloud' ? `Cloud · ${orgName}` : `Self-hosted · ${deployment.version}`;
}
