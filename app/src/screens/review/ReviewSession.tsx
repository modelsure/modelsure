import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useParams, useSearchParams } from 'react-router';
import type { Bench, Case, Contender, Label, Member, ReviewAssignment, Rubric, Run, Workload } from '@fixtures/types';
import type { DataSource, LabelState } from '../../data/DataSource';
import { useDataSource, useSession } from '../../data/context';
import { useData } from '../../data/useData';
import { Button } from '../../components/Button';
import { CopyButton } from '../../components/CopyButton';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { Interval } from '../../components/Interval';
import { IntervalBar } from '../../components/IntervalBar';
import { Kbd } from '../../components/Kbd';
import { ProgressLine } from '../../components/ProgressLine';
import { SkeletonRows } from '../../components/SkeletonRows';
import { VerdictLabel } from '../../components/VerdictLabel';
import { Detailed } from '../../components/Detailed';
import { ShowNumbers } from '../../components/ShowNumbers';
import { Term } from '../../components/Term';
import { BenchContext, CaseOutputPanel, Conversation, comparable, diffText, formatOutput, promptRules } from '../../components/case';
import { CriteriaKeys, RubricPanel } from '../../components/review';
import { MINUS, fmtBracket, fmtCount, plural } from '../../lib/format';
import { cellKey, toCell, toMatrix, toReview, toReviewSession } from '../../lib/href';
import { isReviewer } from '../../lib/roles';
import { sharedScale } from '../../lib/scale';
import { useTitle } from '../../lib/useTitle';
import { CellsToReview } from './CellsToReview';
import { baselineOnLeft, keyToChoice, keyToCriterion, sessionSeed, shuffled, toHuman, toggleCriterion, type Choice } from './labelModel';
import './session.css';

/** `/review/:benchId?contender=`: one blind review session (spec §3.3). Without a contender: pick the cell. */
export default function ReviewSession() {
  const { benchId } = useParams();
  const [params] = useSearchParams();
  const contenderId = params.get('contender');
  const session = useSession();
  useTitle('Review');
  if (!benchId) return <Navigate to={toReview()} replace />;
  if (session.status === 'loading') {
    return <div className="page"><h1 className="page-title">Review</h1><div className="section"><SkeletonRows rows={6} rowH={40} label="Loading" /></div></div>;
  }
  const me = session.data?.member ?? null;
  if (!contenderId) return <PickCell benchId={benchId} me={me} />;
  return <ReviewLoader key={`${benchId}|${contenderId}`} benchId={benchId} contenderId={contenderId} me={me} />;
}

/** No contender in the URL: a reviewer goes to their assignment on the bench; an editor picks a cell. */
function PickCell({ benchId, me }: { benchId: string; me: Member | null }) {
  const reviewer = !!me && isReviewer(me.role);
  const mine = useData((ds) => (reviewer ? ds.listAssignments({ reviewer: me!.handle }) : Promise.resolve([])), [reviewer, me?.handle]);
  if (reviewer) {
    if (mine.status === 'error') return <div className="page"><h1 className="page-title">Review</h1><ErrorLine>{mine.error?.message}</ErrorLine></div>;
    if (!mine.data) return <div className="page"><h1 className="page-title">Review</h1><SkeletonRows rows={4} rowH={40} label="Loading your assignments" /></div>;
    const a = mine.data.find((x) => x.bench_id === benchId);
    if (a) return <Navigate to={toReviewSession(benchId, a.contender_id)} replace />;
    return <div className="page"><h1 className="page-title">Review</h1><EmptyState>Nothing on this benchmark is assigned to you. <Link to={toReview()}>Open your review queue</Link>.</EmptyState></div>;
  }
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1 className="page-title">Review <span className="mono">{benchId}</span></h1>
          <p className="page-meta">Results on this benchmark that say not enough evidence. Least certain first.</p>
        </div>
      </header>
      <div className="section"><CellsToReview benchId={benchId} redirectSingle /></div>
    </div>
  );
}

// ------------------------------------------------------------------ session store

interface Entry { id: string; caseId: string; contenderId: string; human: Label['human'] | 'skip'; criteria: string[] }
/** One case with one contender's output against the baseline. */
interface PairItem { id: string; c: Case; contenderId: string }
/** Labels given through this screen, per data source and bench (labels attach to the bench): what undo takes back. */
const stacks = new WeakMap<DataSource, Map<string, Entry[]>>();
function stackFor(ds: DataSource, key: string): Entry[] {
  let m = stacks.get(ds);
  if (!m) { m = new Map(); stacks.set(ds, m); }
  let s = m.get(key);
  if (!s) { s = []; m.set(key, s); }
  return s;
}

interface SessionData {
  bench: Bench;
  workload: Workload | undefined;
  contender: Contender | undefined;
  baseline: Contender | undefined;
  /** The run with the fewest labels on this bench: where the interval started. */
  start: Run | null;
  run: Run | null;
  /** Pairs to review: the chosen contender's first, then the other contenders' (labels are reused by all). */
  pairs: PairItem[];
  names: Map<string, string>;
  state: LabelState;
  rubric: Rubric | null;
  /** The viewer's assignment on this bench × contender, when they have one. */
  assignment: ReviewAssignment | null;
}

async function loadSession(ds: DataSource, benchId: string, contenderId: string, me: Member | null): Promise<SessionData> {
  const reviewer = !!me && isReviewer(me.role);
  const [bench, workloads, contenders, overview, state, assignments] = await Promise.all([
    ds.getBench(benchId), ds.getWorkloads(), ds.getContenders(), ds.getOverview(), ds.getLabelState(benchId, contenderId),
    me ? ds.listAssignments({ reviewer: me.handle }) : Promise.resolve([]),
  ]);
  const assignment = assignments.find((a) => a.bench_id === benchId && a.contender_id === contenderId && a.status === 'open') ?? null;
  if (reviewer && !assignment) throw new Error('Nothing on this result is assigned to you. Open your review queue.');
  const [rubric, ...snaps] = await Promise.all([ds.getRubric(bench.workload_id), ds.getSnapshot(), ...overview.snapshots.map((s) => ds.getSnapshot(s.id))]);
  const C = new Map(contenders.map((c) => [c.id, c]));
  let start: Run | null = null;
  let fewest = Infinity;
  for (const s of snaps.slice(1)) {
    const r = s.runs.find((x) => x.bench_id === benchId && x.contender_id === contenderId);
    const n = s.bench_states.find((b) => b.bench_id === benchId)?.label_count ?? 0;
    if (r && n < fewest) { start = r; fewest = n; }
  }
  let pairs: PairItem[];
  if (assignment) {
    // An assignment is a list of cases on one contender: the ones this reviewer has not labelled yet.
    const ids = new Set(assignment.case_ids);
    const labelled = new Set(bench.labels.filter((l) => l.reviewer === me!.handle && !l.second_review).map((l) => l.case_id));
    pairs = (await ds.listCases({ benchId, contenderId, filter: 'all' }))
      .filter((c) => ids.has(c.id) && !labelled.has(c.id) && c.contenders[contenderId])
      .map((c) => ({ id: `${c.id}|${contenderId}`, c, contenderId }));
  } else {
    const others = [...new Set(snaps[0]!.runs.filter((r) => r.bench_id === benchId && r.contender_id !== contenderId).map((r) => r.contender_id))];
    const lists = await Promise.all([contenderId, ...others].map(async (cid) =>
      (await ds.listCases({ benchId, contenderId: cid, filter: 'disagreements' }))
        .filter((c) => c.contenders[cid]?.judge)
        .map((c) => ({ id: `${c.id}|${cid}`, c, contenderId: cid }))));
    pairs = lists.flat();
  }
  return {
    bench,
    workload: workloads.find((w) => w.id === bench.workload_id),
    contender: C.get(contenderId),
    baseline: C.get(bench.baseline_contender_id),
    start,
    run: snaps[0]!.runs.find((x) => x.bench_id === benchId && x.contender_id === contenderId) ?? null,
    pairs,
    names: new Map(contenders.map((c) => [c.id, c.label])),
    state,
    rubric,
    assignment,
  };
}

// ------------------------------------------------------------------ the session

function ReviewLoader({ benchId, contenderId, me }: { benchId: string; contenderId: string; me: Member | null }) {
  const res = useData((ds) => loadSession(ds, benchId, contenderId, me), [benchId, contenderId, me?.handle, me?.role]);
  if (res.status === 'error') {
    return (
      <div className="page">
        <h1 className="page-title">Review</h1>
        <ErrorLine>{res.error?.message}</ErrorLine>
        <p className="muted"><Link to={toReview()}>Open the review queue</Link></p>
      </div>
    );
  }
  if (!res.data) {
    return (
      <div className="page">
        <h1 className="page-title">Review</h1>
        <p className="page-meta">Loading the benchmark</p>
        <div className="section"><SkeletonRows rows={6} rowH={40} label="Loading the cases to review" /></div>
      </div>
    );
  }
  return <Session data={res.data} benchId={benchId} contenderId={contenderId} blind={!!me && isReviewer(me.role)} />;
}

function Session({ data, benchId, contenderId, blind }: { data: SessionData; benchId: string; contenderId: string; blind: boolean }) {
  const ds = useDataSource();
  const seed = useMemo(() => sessionSeed(), []);
  const stack = stackFor(ds, `${benchId}|${data.assignment?.id ?? 'bench'}`);
  const [entries, setEntries] = useState<Entry[]>(() => [...stack]);
  const [st, setSt] = useState<LabelState>(data.state);
  const [error, setError] = useState<string | null>(null);
  const [help, setHelp] = useState(false);
  const seq = useRef(0);
  const criteria = useMemo(() => data.rubric?.criteria ?? [], [data.rubric]);

  const order = useMemo(() => {
    const mine = data.pairs.filter((x) => x.contenderId === contenderId);
    return [...shuffled(mine, seed), ...shuffled(data.pairs.filter((x) => x.contenderId !== contenderId), seed)];
  }, [data.pairs, contenderId, seed]);
  const seen = new Set(entries.map((e) => e.id));
  const queue = order.filter((x) => !seen.has(x.id));
  const current = queue[0] ?? null;

  // Progress: an assignment counts its own cases; otherwise the bench's label target.
  const labelled = entries.filter((e) => e.human !== 'skip').length;
  const asg = data.assignment;
  const progress = asg
    ? { done: Math.min(asg.case_ids.length, asg.done + labelled), total: asg.case_ids.length }
    : { done: st.done, total: st.target };
  const finished = !current || (progress.total > 0 && progress.done >= progress.total);
  const progressRef = useRef(progress);
  progressRef.current = progress;
  const doneRef = useRef(0);

  /** Applies the answer of the latest call only, so fast key presses never show an older state. */
  const apply = useCallback(async (p: Promise<LabelState>) => {
    const n = ++seq.current;
    try {
      const next = await p;
      if (n === seq.current) { setSt(next); setError(null); }
    } catch (e) {
      if (n === seq.current) setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const send = useCallback((e: Entry) => {
    // The label may be on another contender's pair; the screen follows the chosen contender's interval.
    void apply(ds.submitLabel({ benchId, contenderId: e.contenderId, caseId: e.caseId, human: e.human, criteria: e.criteria.length ? e.criteria : undefined })
      .then((r) => (e.contenderId === contenderId ? r : ds.getLabelState(benchId, contenderId))));
  }, [apply, ds, benchId, contenderId]);

  // The next case is read from the stack, not from the last render, so every key press lands on its own case.
  const choose = useCallback((ch: Exclude<Choice, 'help' | 'undo'>) => {
    const taken = new Set(stack.map((e) => e.id));
    const next = order.find((x) => !taken.has(x.id));
    const { done, total } = progressRef.current;
    if (!next || (total > 0 && done + doneRef.current >= total)) return;
    const human = ch === 'skip' ? 'skip' : toHuman(ch, baselineOnLeft(seed, next.id));
    const e: Entry = { id: next.id, caseId: next.c.id, contenderId: next.contenderId, human, criteria: [] };
    stack.push(e);
    if (human !== 'skip') doneRef.current += 1;
    setEntries([...stack]);
    send(e);
  }, [order, seed, stack, send]);
  useEffect(() => { doneRef.current = 0; }, [entries]);

  /** 1–9 tick a criterion on the label just given; it is saved again with the criteria. */
  const tick = useCallback((id: string) => {
    const last = stack[stack.length - 1];
    if (!last || last.human === 'skip') return;
    last.criteria = toggleCriterion(last.criteria, id, criteria.map((c) => c.id));
    setEntries([...stack]);
    send(last);
  }, [stack, criteria, send]);

  const undo = useCallback(() => {
    if (!stack.length) return;
    stack.pop();
    setEntries([...stack]);
    void apply(ds.undoLabel(benchId, contenderId));
  }, [stack, ds, benchId, contenderId, apply]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (document.querySelector('dialog[open]')) return;
      const ci = keyToCriterion(e.key, criteria.length);
      if (ci !== null) { e.preventDefault(); tick(criteria[ci]!.id); return; }
      const ch = keyToChoice(e.key);
      if (!ch) return;
      e.preventDefault();
      if (ch === 'help') setHelp((h) => !h);
      else if (ch === 'undo') undo();
      else choose(ch);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [choose, undo, tick, criteria]);

  const { bench, workload } = data;
  const wl = workload?.id ?? bench.workload_id;
  const margin = data.run?.margin_pts ?? bench.margin_pts;
  const start = data.start ?? data.run;
  const scale = sharedScale(
    [...(start ? [start] : []), { ci_low: st.ci_low, ci_high: st.ci_high, quality_diff_pts: st.quality_diff_pts }],
    [margin],
  );
  const rules = promptRules(bench.system_prompt);
  const shareLink = () => Promise.resolve(`${window.location.origin}${toReviewSession(benchId, contenderId)}`);
  const last = entries[entries.length - 1];
  const lastNo = entries.length;

  return (
    <div className={`page label-page${blind ? ' is-blind' : ''}`}>
      <header className="page-head">
        <div>
          <h1 className="page-title">Review <span className="mono">{wl}</span></h1>
          <p className="page-meta">
            <Term id="benchmark" /> v{bench.version}
            {!blind && <><span className="sep">·</span>{fmtCount(bench.case_count)} test cases<span className="sep">·</span><Term id="allowed_drop" /> {margin} points</>}
            {asg && <><span className="sep">·</span>assigned to <span className="mono">{asg.reviewer}</span>{asg.due_on && <>, due {asg.due_on}</>}</>}
            <span className="sep">·</span>blind: sides shuffled per case{blind ? ', model names not shown' : ', model names shown when you finish'}
          </p>
        </div>
        {!blind && (
          <div className="page-actions">
            <CopyButton text={shareLink} label="Copy link for a reviewer" variant="secondary" size={32} />
          </div>
        )}
      </header>

      <section className={`label-status${blind ? ' is-blind' : ''}`} aria-label={blind ? 'Progress' : 'Progress and answer'}>
        <div className="label-now" aria-live="polite">
          <p className="label-line">
            <span className="num">{fmtCount(progress.done)}</span> of <span className="num">{fmtCount(progress.total)}</span> reviewed
            {!blind && <>
              <span className="sep">·</span>answer now: <VerdictLabel verdict={st.verdict} lower />
              <Detailed><span className="sep">·</span><Term id="likely_range" /> now <span className="num">[{fmtBracket(st.ci_low, st.ci_high)}]</span></Detailed>
            </>}
          </p>
          <ProgressLine done={progress.done} total={progress.total} label="Cases reviewed" />
        </div>
        {!blind && (
          <ShowNumbers>
            <div className="label-bars">
              {start && (
                <div className="label-bar">
                  <span className="label-bar-name">{start.calibration_mode === 'judge_only' ? 'Before reviews' : 'Before'}</span>
                  <IntervalBar low={start.ci_low} high={start.ci_high} point={start.quality_diff_pts} verdict={start.verdict} scale={scale} margin={margin}
                    noise={[bench.noise_floor.ci95_low, bench.noise_floor.ci95_high]} width={240} />
                  <Interval point={start.quality_diff_pts} low={start.ci_low} high={start.ci_high} />
                </div>
              )}
              <div className="label-bar">
                <span className="label-bar-name">Now</span>
                <IntervalBar low={st.ci_low} high={st.ci_high} point={st.quality_diff_pts} verdict={st.verdict} scale={scale} margin={margin}
                  noise={[bench.noise_floor.ci95_low, bench.noise_floor.ci95_high]} width={240} />
                <Interval point={st.quality_diff_pts} low={st.ci_low} high={st.ci_high} />
              </div>
              <p className="note">Quality points compared with your current model. Centre: your current model · dashed: allowed drop {MINUS}{margin} · shaded: normal run-to-run variation · scale ±{scale.max}.</p>
            </div>
            <div className="label-explain">
              <p><b>What these reviews do.</b> {asg
                ? <>This result has {plural(asg.case_ids.length, 'case')} assigned to {asg.reviewer}; you are reviewing the ones left.</>
                : <>The AI judge decided {plural(data.pairs.length, 'sampled case')} on this benchmark across its models; the benchmark wants {plural(st.target, 'review')}.</>}
                {' '}Each review says whether you agree with the AI judge, and that agreement sets how far the judge is trusted on every judged case. That is what narrows the likely range.</p>
              <p>The answer becomes switch only when the whole likely range sits above {MINUS}{margin}, and don't switch when it sits below.
                If it still crosses {MINUS}{margin} after the last review, more reviews will not settle it: the benchmark needs more test cases.</p>
              <p>Only the first reviewer's choice on a case corrects the AI judge; a second review counts for agreement only.</p>
            </div>
          </ShowNumbers>
        )}
      </section>

      {error && <ErrorLine>{error}</ErrorLine>}

      {finished ? (
        <Done data={data} st={st} entries={entries} undo={undo} blind={blind} progress={progress}
          cellHref={toMatrix({ sel: [cellKey(wl, contenderId)] })} casesHref={toCell(wl, contenderId)} />
      ) : current && (
        <>
          <section className="label-rules" aria-label="Review guidelines">
            <RubricPanel rubric={data.rubric} rules={rules} defaultOpen={entries.length === 0} />
            <BenchContext systemPrompt={bench.system_prompt} tools={bench.tools} />
          </section>
          {last && last.human !== 'skip' && criteria.length > 0 && (
            <CriteriaKeys criteria={criteria} ticked={last.criteria} onToggle={tick}
              lead={<>Case {lastNo} saved as <b>{sideWord(last, seed)}</b>. What decided it? Press <Kbd>1</Kbd>–<Kbd>{Math.min(9, criteria.length)}</Kbd> to tick; optional.</>} />
          )}
          <Pair c={current.c} contenderId={current.contenderId} pairId={current.id} seed={seed} n={entries.length + 1}
            left={Math.max(0, Math.min(queue.length, progress.total - progress.done))} />
          <div className="label-actions" role="group" aria-label="Your review">
            <Button onClick={() => choose('left')}><Kbd>A</Kbd> A left is better</Button>
            <Button onClick={() => choose('tie')}><Kbd>T</Kbd> Tie</Button>
            <Button onClick={() => choose('right')}><Kbd>B</Kbd> B right is better</Button>
            <span className="label-actions-gap" />
            <Button variant="ghost" onClick={() => choose('skip')}><Kbd>S</Kbd> Skip</Button>
            <Button variant="ghost" onClick={undo} disabled={!entries.length}><Kbd>U</Kbd> Undo</Button>
            <Button variant="ghost" onClick={() => setHelp((h) => !h)} aria-expanded={help}><Kbd>?</Kbd> Keys</Button>
          </div>
          <p className={`label-keys${help ? ' is-open' : ''}`}>
            <Kbd>A</Kbd> A left is better · <Kbd>B</Kbd> B right is better · <Kbd>T</Kbd> tie · <Kbd>S</Kbd> skip · <Kbd>U</Kbd> undo
            {criteria.length > 0 && <> · <Kbd>1</Kbd>–<Kbd>{Math.min(9, criteria.length)}</Kbd> tick a criterion on the last review</>}
            {help && <> · Each letter saves the review and moves to the next case; there is no confirm step. Skipped cases do not count.</>}
          </p>
        </>
      )}
      {!finished && data.pairs.length === 0 && (
        <EmptyState>Nothing to review. Every case on this result is reviewed, or fully checked without the AI judge.</EmptyState>
      )}
      <p className="note label-foot">
        <Link to={toReview()}>{blind ? 'Your review queue' : 'Review queue'}</Link>
      </p>
    </div>
  );
}

/** The side the reviewer picked, as they saw it: `A better`, `B better`, `tie`. */
function sideWord(e: Entry, seed: string): string {
  if (e.human === 'tie') return 'tie';
  const baseLeft = baselineOnLeft(seed, e.id);
  const left = (e.human === 'baseline') === baseLeft;
  return left ? 'A better' : 'B better';
}

function Pair({ c, contenderId, pairId, seed, n, left }: { c: Case; contenderId: string; pairId: string; seed: string; n: number; left: number }) {
  const entry = c.contenders[contenderId]!;
  const base = formatOutput(c.baseline.output);
  const cont = formatOutput(entry.output ?? c.baseline.output);
  const bl = baselineOnLeft(seed, pairId);
  const L = bl ? base : cont;
  const R = bl ? cont : base;
  const d = diffText(comparable(L), comparable(R));
  const plain = (s: typeof d.a, f: typeof L) => (f.kind === 'tool_call' ? undefined : d.same || d.skipped ? undefined : s);
  return (
    <section className="pair" aria-label={`Case ${n}`}>
      <div className="pair-head">
        <h2 className="section-title">Case {n} <span className="subtle">· {plural(left, 'case')} to go · traffic type <span className="mono">{c.stratum}</span></span></h2>
      </div>
      <Conversation messages={c.messages} open={1} />
      <div className="pair-outputs">
        <CaseOutputPanel title="A" sub="press A if this is better" output={L} segments={plain(d.a, L)} />
        <CaseOutputPanel title="B" sub="press B if this is better" output={R} segments={plain(d.b, R)} />
      </div>
    </section>
  );
}

function Done({ data, st, entries, undo, blind, progress, cellHref, casesHref }: {
  data: SessionData; st: LabelState; entries: Entry[]; undo: () => void; blind: boolean;
  progress: { done: number; total: number }; cellHref: string; casesHref: string;
}) {
  const wl = data.workload?.id ?? data.bench.workload_id;
  const name = data.contender?.label ?? st.contenderId;
  const count = (h: Entry['human']) => entries.filter((e) => e.human === h).length;
  const resolved = st.verdict !== 'not_enough_evidence';
  const used = [...new Set(entries.map((e) => e.contenderId))];
  const ticked = entries.filter((e) => e.criteria.length).length;

  if (blind) {
    return (
      <section className="label-done" aria-labelledby="label-done-title">
        <h2 className="section-title" id="label-done-title">{data.pairs.length === 0 ? 'Nothing left to review on this assignment' : 'Assignment reviewed.'}</h2>
        <p className="label-done-line"><span className="num">{fmtCount(progress.done)}</span> of <span className="num">{fmtCount(progress.total)}</span> cases on <span className="mono">{wl}</span>. Your reviews are saved.</p>
        {entries.length > 0 && (
          <p className="muted">This session: {plural(entries.length - count('skip'), 'review')}{count('skip') ? `, ${count('skip')} skipped` : ''}{ticked ? `, ${ticked} with a criterion ticked` : ''}.</p>
        )}
        <div className="page-actions">
          <Button variant="primary" href={toReview()}>Back to your queue</Button>
          {entries.length > 0 && <Button variant="ghost" onClick={undo}><Kbd>U</Kbd> Undo last review</Button>}
        </div>
      </section>
    );
  }

  return (
    <section className="label-done" aria-labelledby="label-done-title">
      <h2 className="section-title" id="label-done-title">{data.pairs.length === 0 ? 'Nothing to review on this result' : 'Reviews done.'}</h2>
      <p className="label-done-line">
        <span className="mono">{wl}</span> × <span className="mono">{name}</span> is {resolved ? 'now' : 'still'}{' '}
        <VerdictLabel verdict={st.verdict} lower />.
      </p>
      {!resolved && (
        <p className="muted">It could still be worse by more than you allow, so more reviews will not settle it. The answer is more test cases on this benchmark.</p>
      )}
      <ShowNumbers>
        <p><Interval point={st.quality_diff_pts} low={st.ci_low} high={st.ci_high} /> quality points compared with your current model.</p>
      </ShowNumbers>
      {entries.length > 0 && (
        <p className="muted">
          You reviewed {plural(entries.length - count('skip'), 'case')}: model better {count('contender')}, current model better {count('baseline')}, tie {count('tie')}
          {count('skip') ? `, skipped ${count('skip')}` : ''}. Your current model was <span className="mono">{data.baseline?.label ?? data.bench.baseline_contender_id}</span>,
          {' '}{used.length > 1 ? 'the models compared ' : 'the model compared '}
          {used.map((id, i) => <span key={id}>{i ? ', ' : ''}<span className="mono">{data.names.get(id) ?? id}</span></span>)}.
        </p>
      )}
      <div className="page-actions">
        <Button variant="primary" href={cellHref}>Back to the result</Button>
        <Button href={casesHref}>Open its cases</Button>
        {entries.length > 0 && <Button variant="ghost" onClick={undo}><Kbd>U</Kbd> Undo last review</Button>}
      </div>
    </section>
  );
}
