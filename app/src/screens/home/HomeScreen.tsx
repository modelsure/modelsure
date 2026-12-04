// Home (docs/12 §6.2): "Are you on the right model?" The answer as a headline, four figures, what is coming,
// then one row per workload; below, what you spend, what needs you, what changed, traffic and the testing budget.
// Glance first, sentence second: every full plain sentence is one step away (row expansion, Detailed, screen
// readers). Every status and item links to the exact screen behind it.
import { useMemo, type ReactNode } from 'react';
import { Link, Navigate } from 'react-router';
import type { Dashboard, EvalBudget, LiveState, SignOff } from '@fixtures/types';
import { useData } from '../../data/useData';
import { useSession } from '../../data/context';
import { useAccount, useAssignments, useBudget, useCapture, useDashboard, useLive, useOnboarding } from '../../data/hooks';
import { ErrorLine } from '../../components/EmptyState';
import { homeHeadline, homeSummary } from '../../lib/plain';
import { fmtCount, fmtDate, fmtDateTime, fmtDollars } from '../../lib/format';
import { toConnect, toSources, toWelcome } from '../../lib/href';
import { useIsDetailed } from '../../lib/detail';
import { useTitle } from '../../lib/useTitle';
import { bannerText, comingEvents, eventWord, firstDue, fmtDelta, homeV4, plainCtx, type ComingEvent, type HomeV4 } from './homeModel';
import { BudgetTile, BudgetTileEmpty, ChangesPanel, ComingAlert, NeedsYouPanel, PanelState, SpendPanel, TrafficTile } from './panels';
import { WorkloadList } from './WorkloadList';
import css from './home.module.css';

const TITLE = 'Are you on the right model?';

export default function HomeScreen() {
  useTitle('Home');
  const session = useSession();
  const dash = useDashboard();
  const onboarding = useOnboarding();
  const account = useAccount();
  const overview = useData((ds) => ds.getOverview(), []);
  const contenders = useData((ds) => ds.getContenders(), []);
  const sources = useData((ds) => ds.getSources(), []);
  const live = useLive();
  const capture = useCapture();
  const budget = useBudget();
  const assignments = useAssignments();
  const events = useData((ds) => ds.getWatchEvents(), []);
  // v4 facts (speed, savings hints, post-switch checks) need the results behind the dashboard; Home reads without them.
  const results = useData(async (ds) => {
    const [snapshot, workloads, signOffs] = await Promise.all([ds.getSnapshot(), ds.getWorkloads(), ds.listSignOffs().catch(() => [] as SignOff[])]);
    return { snapshot, workloads, signOffs };
  }, []);

  const names = useMemo(() => {
    const m = new Map((contenders.data ?? []).map((c) => [c.id, c.label]));
    return (id: string) => m.get(id) ?? id;
  }, [contenders.data]);

  const ctx = useMemo(() => plainCtx(names, assignments.data, events.data), [names, assignments.data, events.data]);
  const cloud = session.data?.deployment.mode === 'cloud';
  const d = dash.data;
  const v4 = useMemo(() => (d && results.data ? homeV4(d, results.data.snapshot, results.data.workloads, results.data.signOffs) : null), [d, results.data]);

  if (dash.status === 'error') {
    return <Page><ErrorLine>{dash.error?.message}</ErrorLine></Page>;
  }
  if (d === undefined || (d === null && onboarding.status === 'loading')) {
    return <Page><HomeSkeleton /></Page>;
  }

  if (d === null) {
    const o = onboarding.data;
    // Cloud, no results yet: carry on with setup where it was left (docs/12 §5, route `/`).
    if (cloud && o && o.step !== 'done') return <Navigate to={toWelcome(o.step)} replace />;
    const noSource = sources.status === 'success' && !sources.data?.length;
    return (
      <Page>
        <FirstRun noSource={noSource} connectHref={o ? toWelcome('connect') : toConnect()} />
      </Page>
    );
  }

  const org = account.data?.orgs.find((x) => x.id === account.data?.current_org_id)?.name ?? overview.data?.org.name;
  const named = contenders.status === 'success';
  const coming = comingEvents(d);
  return (
    <Page
      headline={homeHeadline(d)}
      summary={named ? homeSummary(d, names) : null}
      meta={<>as of <span className="num">{fmtDateTime(d.as_of)}</span>{org ? <> · {org}</> : null}</>}
    >
      <Tiles d={d} live={live.data ?? null} budget={budget.data ?? null} coming={coming} names={names} v4={v4} />
      {named && coming.length > 0 && <ComingAlert events={coming} text={bannerText(d, names) ?? ''} names={names} />}
      {named ? <WorkloadList d={d} names={names} v4={v4} /> : <PanelState status={contenders.status === 'error' ? 'error' : 'loading'} error={contenders.error} rows={6} />}
      <div className={css.grid}>
        <div className={css.colWide}>
          <SpendPanel d={d} names={names} hints={v4?.hints} />
          <div className={css.tiles2}>
            {live.status === 'error' ? <ErrorTile title="Traffic today" error={live.error} /> : live.data === undefined
              ? <PanelState status="loading" /> : <TrafficTile live={live.data} capture={capture.data ?? null} series={d.series} />}
            {budget.status === 'error' ? <ErrorTile title="Testing budget" error={budget.error} /> : budget.data === undefined
              ? <PanelState status="loading" /> : budget.data ? <BudgetTile budget={budget.data} next={live.data?.next_run ?? null} /> : <BudgetTileEmpty />}
          </div>
        </div>
        <div className={css.colNarrow}>
          <NeedsYouPanel d={d} ctx={ctx} />
          <ChangesPanel d={d} ctx={ctx} />
        </div>
      </div>
    </Page>
  );
}

/** Four figures: spend now, spend with the best proven models, what needs you, and the nearest forced change (or traffic). */
function Tiles({ d, live, budget, coming, names, v4 }: { d: Dashboard; live: LiveState | null; budget: EvalBudget | null; coming: ComingEvent[]; names: (id: string) => string; v4: HomeV4 | null }) {
  const detailed = useIsDetailed();
  // Models over a speed or rate limit are left out of the best total (docs/13 §3.1): their workloads stay on the current model.
  const back = v4?.heldBack.usd ?? 0;
  const s = back && d.spend.best_usd !== null ? {
    ...d.spend, best_usd: d.spend.best_usd + back,
    best_low_usd: d.spend.best_low_usd !== null ? d.spend.best_low_usd + back : null,
    best_high_usd: d.spend.best_high_usd !== null ? d.spend.best_high_usd + back : null,
  } : d.spend;
  const due = firstDue(d.needs_you);
  const next = coming[0];
  const diff = s.best_usd !== null ? s.best_usd - s.now_usd : null;
  const pct = diff !== null && s.now_usd > 0 ? Math.round((diff / s.now_usd) * 100) : null;
  return (
    <dl className={css.stats}>
      <Stat label="Monthly spend now" value={fmtDollars(s.now_usd)} sub={<>about, on {fmtCount(d.workloads.length)} {d.workloads.length === 1 ? 'workload' : 'workloads'}</>} />
      <Stat
        label="With the best proven models"
        value={s.best_usd !== null ? fmtDollars(s.best_usd) : '—'}
        sub={diff === null ? 'no model proven yet' : detailed && s.best_low_usd !== null && s.best_high_usd !== null
          ? <><span className="num">{fmtDelta(diff)}</span> a month · likely <span className="num">{fmtDollars(s.best_low_usd)}–{fmtDollars(s.best_high_usd)}</span></>
          : <><span className="num">{fmtDelta(diff)}</span> a month{pct !== null && Math.abs(pct) >= 1 ? <> · <span className="num">{pct > 0 ? '+' : '−'}{Math.abs(pct)}%</span></> : null}</>}
        note={v4?.heldBack.count ? `leaves out ${v4.heldBack.count === 1 ? '1 model' : `${fmtCount(v4.heldBack.count)} models`} over a speed or rate limit` : undefined}
      />
      <Stat
        label="Needs you"
        value={fmtCount(d.needs_you.length)}
        sub={d.needs_you.length === 0 ? 'nothing right now' : due ? <>first due <span className="num">{fmtDate(due)}</span></> : 'no due dates'}
        href="#home-needs"
      />
      {next ? (
        <Stat
          label={next.kind === 'retires' ? 'Your current model retires in' : `${eventWord(next)} in`}
          value={fmtCount(next.days)} unit={next.days === 1 ? 'day' : 'days'}
          sub={<><span className="mono">{names(next.model_id)}</span> · <span className="num">{fmtDate(next.on)}</span></>}
          caution
        />
      ) : live ? (
        <Stat label="Requests today" value={fmtCount(live.records_today)} sub={<><span className="num">{fmtCount(live.bodies_today)}</span> kept in full for testing</>} />
      ) : budget ? (
        <Stat label="Testing spent this month" value={fmtDollars(budget.spent_usd)} sub={budget.monthly_usd !== null ? <>of <span className="num">{fmtDollars(budget.monthly_usd)}</span></> : 'no monthly maximum'} />
      ) : (
        <Stat label="Workloads compared" value={fmtCount(d.workloads.length)} sub="on your own traffic" />
      )}
    </dl>
  );
}

function Stat({ label, value, unit, sub, note, href, caution }: { label: string; value: string; unit?: string; sub?: ReactNode; note?: string; href?: string; caution?: boolean }) {
  return (
    <div className={`${css.stat}${caution ? ` ${css.statCaution}` : ''}`}>
      <dt className={css.statLabel}>{label}</dt>
      <dd className={css.statValue}>{href ? <a href={href} className={css.statLink}>{value}</a> : value}{unit && <span className={css.statUnit}> {unit}</span>}</dd>
      {sub && <dd className={css.statSub}>{sub}</dd>}
      {note && <dd className={css.statSub}>{note}</dd>}
    </div>
  );
}

function ErrorTile({ title, error }: { title: string; error?: Error }) {
  return (
    <section className={`${css.panel} ${css.tile}`}>
      <div className={css.panelHead}><h2 className={css.panelTitle}>{title}</h2></div>
      <ErrorLine>{error?.message}</ErrorLine>
    </section>
  );
}

/** No results yet: the next step, named and linked, with what happens after it. */
function FirstRun({ noSource, connectHref }: { noSource: boolean; connectHref: string }) {
  const steps = [
    { title: 'Connect a source', text: 'ModelSure reads a copy of your model calls. It is not in your request path.', done: !noSource },
    { title: 'Workloads appear', text: 'Requests that share a system prompt and tools become one workload.', done: false },
    { title: 'First answers', text: 'Each workload gets one answer per model: switch, don’t switch or not enough evidence.', done: false },
  ];
  return (
    <section className={css.first} aria-labelledby="home-first">
      <h2 className={css.firstTitle} id="home-first">{noSource ? 'Connect your first source' : 'No results yet'}</h2>
      <p className={css.firstLead}>
        {noSource ? 'Home fills in once ModelSure sees your traffic and runs the first test.' : 'Results appear after the first test run.'}
      </p>
      <ol className={css.steps}>
        {steps.map((s, i) => (
          <li key={s.title} className={`${css.step}${s.done ? ` ${css.stepDone}` : ''}`}>
            <span className={css.stepN} aria-hidden="true">{i + 1}</span>
            <span className={css.stepTitle}>{s.title}{s.done && <span className="visually-hidden"> (done)</span>}</span>
            <span className={css.stepText}>{s.text}</span>
          </li>
        ))}
      </ol>
      <p className={css.firstAction}>
        {noSource
          ? <Link to={connectHref} className="btn btn-primary">Connect your first source</Link>
          : <Link to={toSources()} className="btn btn-secondary">Open Traffic</Link>}
      </p>
    </section>
  );
}

function HomeSkeleton() {
  return (
    <div className={css.skeleton} role="status" aria-label="Loading Home">
      <span className={css.skLine} style={{ width: '46%', height: 28 }} />
      <span className={css.skLine} style={{ width: '62%', height: 12, marginTop: 12 }} />
      <div className={css.stats} aria-hidden="true">
        {[0, 1, 2, 3].map((i) => <div key={i} className={css.stat}><span className={css.skLine} style={{ width: '50%', height: 10 }} /><span className={css.skLine} style={{ width: '40%', height: 24, marginTop: 10 }} /></div>)}
      </div>
      <div className={css.skRows} aria-hidden="true">
        {[0, 1, 2, 3, 4, 5].map((i) => <span key={i} className={css.skRow} />)}
      </div>
    </div>
  );
}

function Page({ headline, summary, meta, children }: { headline?: string; summary?: string | null; meta?: ReactNode; children: ReactNode }) {
  return (
    <div className={`page ${css.page}`}>
      <header className={css.head}>
        <div className={css.eyebrowRow}>
          <h1 className={css.h1}>{TITLE}</h1>
          {meta && <p className={css.meta}>{meta}</p>}
        </div>
        {headline && <p className={css.headline}>{headline}</p>}
        {summary && <p className={css.answer}>{summary}</p>}
      </header>
      {children}
    </div>
  );
}
