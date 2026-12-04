import { useState } from 'react';
import type { Bench, Contender, SignOff, Snapshot, Workload } from '@fixtures/types';
import { EXPORT_FORMATS, decisionExport, type ExportFormat } from '../lib/exportFormats';
import { verificationText } from '../lib/plain';
import { fmtDate, plural } from '../lib/format';
import { shortHash } from '../lib/signoff';
import { downloadValidationRecord } from '../lib/validationRecord';
import { CodeBlock } from './CodeBlock';
import { ErrorLine } from './EmptyState';

export interface RecordedDecisionProps {
  signOff: SignOff; contenders: Contender[];
  /** For the validation record; the record is still made without them, with fewer facts. */
  snapshot?: Snapshot | null; benches?: Bench[]; workloads?: Workload[];
  why?: (workloadId: string, toContenderId: string) => string | null;
  asOf: string;
}

/**
 * One recorded decision (docs/13 §2.5, §5.2). Default: who and when, and the post-switch check in one sentence.
 * One click: the config change in the format of your stack, and the validation record download.
 */
export function RecordedDecision({ signOff: s, contenders, snapshot = null, benches = [], workloads = [], why, asOf }: RecordedDecisionProps) {
  const [exportOpen, setExportOpen] = useState(false);
  const [format, setFormat] = useState<ExportFormat>(s.diff_format === 'litellm' ? 'litellm' : 'github-pr');
  const [err, setErr] = useState<string | null>(null);
  const v = s.verification ? verificationText(s.verification) : null;
  const info = EXPORT_FORMATS.find((f) => f.id === format)!;
  const text = exportOpen ? decisionExport(format, { signOff: s, contenders, why }) : null;

  const download = () => {
    setErr(null);
    downloadValidationRecord({ signOff: s, snapshot, benches, workloads, contenders, generatedAt: asOf })
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : 'The validation record could not be made in this browser.'));
  };

  return (
    <div className="decision-rec">
      <div className="decision-line">
        <span>Decision recorded by {s.approver} · {fmtDate(s.recorded_at)} · {plural(s.moves.length, 'workload')} · config change {shortHash(s.diff_sha256)}
          {s.note && <> <span className="note-text">· {s.note}</span></>}</span>
        <button type="button" className="link-btn" aria-expanded={exportOpen} onClick={() => setExportOpen((o) => !o)}>Export config change</button>
        <button type="button" className="link-btn" onClick={download}>Download validation record</button>
      </div>
      {v && <p className={`decision-check${s.verification!.status === 'prediction_missed' ? ' missed' : s.verification!.status === 'pending' ? ' pending' : ''}`}>{v.text}</p>}
      {/* A move whose live results differ is the one thing to act on: its own sentence shows by default. */}
      {s.moves.filter((m) => m.verification?.status === 'prediction_missed').map((m) => (
        <p key={m.workload_id} className="decision-check missed">{verificationText(m.verification!).text}</p>
      ))}
      {err && <ErrorLine>{err}</ErrorLine>}
      {exportOpen && (
        <div className="export-menu">
          <div className="export-formats" role="group" aria-label="Config change format">
            {EXPORT_FORMATS.map((f) => (
              <button key={f.id} type="button" aria-pressed={f.id === format} disabled={f.status === 'coming'} onClick={() => setFormat(f.id)}>
                {f.label}{f.status === 'coming' ? ' · coming' : f.status === 'template' ? ' · template' : ''}
              </button>
            ))}
          </div>
          {text !== null && <CodeBlock title={info.file} code={text} />}
        </div>
      )}
    </div>
  );
}
