import type { Deployment } from '@fixtures/types';
import { modeLabelText } from '../lib/mode';

/** Nav right, before the source status (spec §3.2): 12 mono --fg-subtle. No badge, no colour. */
export function ModeLabel({ deployment, orgName }: { deployment: Pick<Deployment, 'mode' | 'version'>; orgName: string }) {
  return <span className="mode-label">{modeLabelText(deployment, orgName)}</span>;
}
