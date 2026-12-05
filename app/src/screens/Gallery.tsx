// Internal component gallery (dev only, /_gallery). Not linked from the product.
import { useState } from 'react';
import type { Bench, Run } from '@fixtures/types';
import {
  Button, CodeBlock, CopyButton, DetailToggle, Dialog, EmptyState, ErrorLine, Interval, IntervalBar, Kbd, MatrixCell, Money, Pct, PlainResult, Term,
  ProgressLine, RetirementBanner, ScaleLegend, SegmentedControl, SkeletonRows, Table, Td, Th, VerdictChip, VerdictLabel, VerdictMark,
} from '../components';
import { useData } from '../data/useData';
import { sharedScale } from '../lib/scale';
import { toMatrix } from '../lib/href';
import { setTheme } from '../lib/theme';
import { ForceDetail } from '../lib/detail';
import { plainInputFor } from '../lib/plainInput';
import type { PlainInput } from '../lib/plain';
import type { RetireTag } from '../lib/verdict';

interface GalleryCell { key: string; run: Run | null; input: PlainInput; tag: RetireTag | null; replayLevel?: string;
  state?: 'running' | 'error'; progress?: { done: number; total: number }; error?: string; held?: { estimate_usd: number; held_at: string } | null }

export default function Gallery() {
  const snap = useData(async (ds) => {
    const [s, workloads, contenders, ov] = await Promise.all([ds.getSnapshot(), ds.getWorkloads(), ds.getContenders(), ds.getOverview()]);
    const r = s.runs[0];
    return { ...s, workloads, contenders, asOf: ov.as_of, bench: r ? await ds.getBench(r.bench_id) : undefined };
  }, []);
  const [open, setOpen] = useState(false);
  const bench: Bench | undefined = snap.data?.bench;
  const cells: GalleryCell[] = [];
  if (snap.data && bench) {
    const d = snap.data;
    const w = d.workloads.find((x) => x.id === bench.workload_id);
    const C = new Map(d.contenders.map((c) => [c.id, c]));
    const onBench = d.runs.filter((r) => r.bench_id === bench.id);
    const pick = (v: Run['verdict']) => onBench.find((r) => r.verdict === v) ?? d.runs.find((r) => r.verdict === v);
    const mk = (key: string, r: Run | null, extra: Partial<GalleryCell> = {}): GalleryCell | null => {
      const b = r && r.bench_id !== bench.id ? undefined : bench;
      const model = C.get(r?.contender_id ?? onBench[0]?.contender_id ?? '');
      if (!w || !b || !model) return null;
      const current = C.get(w.baseline_contender_id) ?? model;
      return { key, run: r, tag: null, input: plainInputFor({ snapshot: d, run: r, bench: b, workload: w, model, current, asOf: d.asOf }), ...extra };
    };
    const sw = pick('switch'); const ds_ = pick('dont_switch'); const ne = pick('not_enough_evidence');
    for (const c of [
      mk('switch', sw ?? null), mk('tag', sw ?? null, { tag: 'best available' }), mk('dont', ds_ ?? null), mk('nee', ne ?? null),
      mk('judge', sw ? { ...sw, cached: true, calibration_mode: 'judge_only' } : null, { replayLevel: 'step-level' }),
      mk('running', onBench[0] ?? null, { state: 'running', progress: { done: 148, total: 150 } }),
      mk('error', null, { state: 'error', error: 'endpoint answered 401' }),
      mk('held', null, { held: { estimate_usd: 4.2, held_at: d.as_of } }),
      mk('none', null),
    ]) if (c) cells.push(c);
  }
  const scale = sharedScale(snap.data?.runs ?? []);
  const verdicts = ['switch', 'dont_switch', 'not_enough_evidence'] as const;
  return (
    <div className="page" style={{ display: 'grid', gap: 'var(--space-8)', maxWidth: 1100 }}>
      <div className="page-head">
        <h1 className="page-title">Component gallery</h1>
        <div className="page-actions">
          <Button size={28} onClick={() => setTheme('light')}>Light</Button>
          <Button size={28} onClick={() => setTheme('dark')}>Dark</Button>
          <Button size={28} variant="ghost" onClick={() => setTheme('system')}>System</Button>
        </div>
      </div>

      <section style={{ display: 'grid', gap: 12 }}>
        <h2 className="section-title">Verdicts</h2>
        <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', alignItems: 'center' }}>
          {verdicts.map((v) => <VerdictMark key={v} verdict={v} />)}
          {verdicts.map((v) => <VerdictLabel key={v} verdict={v} />)}
          <VerdictLabel verdict="switch" tag="best available" /> <VerdictLabel verdict="dont_switch" tag="closest option" />
        </div>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', filter: 'none' }}>{verdicts.map((v) => <VerdictChip key={v} verdict={v} />)}</div>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', filter: 'grayscale(1)' }}>{verdicts.map((v) => <VerdictChip key={v} verdict={v} />)}</div>
      </section>

      <section style={{ display: 'grid', gap: 12 }}>
        <h2 className="section-title">Figures</h2>
        <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
          <Interval point={-0.4} low={-1.3} high={0.5} />
          <Interval point={0} low={-0.04} high={0.9} />
          <Money usd={23900} low={23100} high={24800} />
          <Money usd={-9200} low={-10100} high={-8400} signed />
          <Money usd={0.96} />
          <Pct value={-46} /><Pct value={12} /><Pct value={0.2} />
        </div>
        <IntervalBar low={-1.3} high={0.5} point={-0.4} verdict="switch" scale={{ max: 6 }} margin={5} noise={[-0.5, 0.5]} />
        <IntervalBar low={-4.6} high={-1.6} point={-3.1} verdict="dont_switch" scale={{ max: 6 }} margin={2} />
        <IntervalBar low={-3.8} high={2} point={-0.9} verdict={null} scale={{ max: 6 }} margin={5} />
        <ScaleLegend scale={{ max: 6 }} levelPct={0.975} margin={[5, 2]} comparisons={96} />
        <RetirementBanner date="2027-01-14" workloadIds={['ticket-summary', 'lead-extract']} />
      </section>

      <section style={{ display: 'grid', gap: 12 }}>
        <h2 className="section-title">Result states, Simple and Detailed</h2>
        {cells.length > 0 && bench && (['simple', 'detailed'] as const).map((lvl) => (
          <ForceDetail key={lvl} level={lvl}>
            <p className="note">{lvl === 'simple' ? 'Simple' : 'Detailed'}</p>
            <table className="mx" style={{ width: 'auto', minWidth: 0 }}>
              <tbody>
                <tr>
                  {cells.map((c) => (
                    <td className="cell" key={c.key}>
                      <MatrixCell run={c.run} bench={c.input.bench} scale={scale} href={toMatrix()} selected={false} tag={c.tag} plain={c.input}
                        replayLevel={c.replayLevel} state={c.state} progress={c.progress} error={c.error} held={c.held} earlyStop />
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </ForceDetail>
        ))}
        {cells.slice(0, 3).map((c) => (
          <div key={c.key} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 24 }}>
            <ForceDetail level="simple"><PlainResult input={{ ...c.input, run: c.run, tag: c.tag }} variant="summary" /></ForceDetail>
            <ForceDetail level="detailed"><PlainResult input={{ ...c.input, run: c.run, tag: c.tag }} variant="summary" /></ForceDetail>
          </div>
        ))}
        {cells[0] && <PlainResult input={{ ...cells[0].input, run: cells[0].run }} variant="line" />}
        <p>First use of a term: <Term id="likely_range" />, <Term id="allowed_drop" />, <Term id="current_model" />.</p>
        <DetailToggle />
      </section>

      <section style={{ display: 'grid', gap: 12 }}>
        <h2 className="section-title">Controls</h2>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <Button variant="primary">Add contender</Button>
          <Button>Export</Button>
          <Button variant="ghost">Cancel</Button>
          <Button size={28}>Small</Button>
          <Button size={40}>Large</Button>
          <CopyButton text="uvx modelsure" />
          <Kbd>A</Kbd><Kbd>?</Kbd>
          <Button onClick={() => setOpen(true)}>Open dialog</Button>
        </div>
        <SegmentedControl items={[{ label: 'Verdicts', href: '/matrix' }, { label: 'Cost', href: '/matrix/cost' }, { label: 'Watch', href: '/matrix/watch' }]} current={0} label="Example" />
        <ProgressLine done={148} total={150} />
        <CodeBlock title="terminal" code={'$ modelsure run support-triage --model gpt-5-mini\n# the config change\n-      model: a\n+      model: b'} />
        <Dialog open={open} onClose={() => setOpen(false)} title="Dialog"><p>Esc closes; focus returns to the opener.</p></Dialog>
      </section>

      <section style={{ display: 'grid', gap: 12 }}>
        <h2 className="section-title">Table and states</h2>
        <Table>
          <thead><tr><Th>Workload</Th><Th numeric>Cases</Th><Th numeric>Quality</Th></tr></thead>
          <tbody>
            <tr><Td className="mono">support-triage</Td><Td numeric>412</Td><Td numeric><Interval point={-0.4} low={-1.3} high={0.5} /></Td></tr>
            <tr><Td className="mono">order-status</Td><Td numeric>1,500</Td><Td numeric><Interval point={0.1} low={-0.4} high={0.6} /></Td></tr>
          </tbody>
        </Table>
        <EmptyState>No bench yet. Run <code>modelsure bench build</code>, or import a file in Sources.</EmptyState>
        <ErrorLine>Price for qwen3-32b unknown. Add it in modelsure.yaml.</ErrorLine>
        <SkeletonRows rows={3} rowH={32} />
      </section>
    </div>
  );
}
