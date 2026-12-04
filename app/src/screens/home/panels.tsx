// The Home panels (docs/12 §6.2). Each takes what it reads, so one failed fetch costs one panel, not the page.
// Glance first: figures, chips and short labels carry each panel; the full plain sentences stay one step away.
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { CaptureSettings, CostOptimizationHint, Dashboard, EvalBudget, LiveState } from '@fixtures/types';
import { SavingsHints } from '../../components/SavingsHints';
import { BarList, Meter, StackedColumns, longDay, shortDay } from '../../components/charts';
import { ShowNumbers } from '../../components/ShowNumbers';
import { ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { needsYouShort } from '../../lib/plain';
import { fmtCount, fmtDate, fmtDollars, fmtMonth, fmtRate } from '../../lib/format';
import { toCapture, toCost, toLive, toSettings, toSources } from '../../lib/href';
import { useIsDetailed } from '../../lib/detail';
import {
  budgetText, changeSentence, type ComingEvent, daysUntil, eventWord, fmtDelta, needsYouHref, needsYouSentence, type PlainCtx, recentChanges,
  relDays, requestSeries, sortNeedsYou, spendBars, spendLines, spendSeries, trafficLine,
} from './homeModel';
import css from './home.module.css';

type Names = (id: string) => string;

export function PanelState({ status, error, rows = 3 }: { status: 'loading' | 'error'; error?: Error; rows?: number }) {
  return status === 'loading' ? <SkeletonRows rows={rows} rowH={32} /> : <ErrorLine>{error?.message ?? 'This panel did not load. Reload the page.'}</ErrorLine>;
}

/** A panel: a title, an optional link on the right, then its content. Hairline on top, no card. */
export function Panel({ id, title, link, children, className }: { id: string; title: string; link?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`${css.panel}${className ? ` ${className}` : ''}`} aria-labelledby={id}>
      <div className={css.panelHead}>
        <h2 className={css.panelTitle} id={id}>{title}</h2>
        {link && <span className={css.panelLink}>{link}</span>}
      </div>
      {children}
    </section>
  );
}

/** Panel 0: what is coming that forces a move, as one compact line of facts. The sentence is read to screen readers. */
export function ComingAlert({ events, text, names }: { events: ComingEvent[]; text: string; names: Names }) {
  const models = [...new Set(events.map((e) => e.model_id))];
  return (
    <div className={css.alert} role="note">
      <p className="visually-hidden">{text}</p>
      <div className={css.alertBody} aria-hidden="true">
        {models.map((m) => {
          const es = events.filter((e) => e.model_id === m);
          return (
            <div key={m} className={css.alertModel}>
              <span className={css.alertName}>{names(m)}</span>
              {es.map((e) => (
                <span key={e.kind} className={css.alertFact}>
                  <span className={css.alertWord}>{eventWord(e)}</span>
                  <span className="num">{fmtDate(e.on)}</span>
                  <span className={css.alertDays}>{relDays(e.days)}</span>
                </span>
              ))}
              <span className={css.alertFact}><span className={css.alertWord}>Used by</span><span className="num">{fmtCount(es[0]!.users)}</span><span className={css.alertDays}>{es[0]!.users === 1 ? 'workload' : 'workloads'}</span></span>
            </div>
          );
        })}
      </div>
      <Link to={toCost()} className={css.alertLink}>Compare costs</Link>
    </div>
  );
}

/** Panel 2: what do I spend now, and what could I spend? */
export function SpendPanel({ d, names, hints }: { d: Dashboard; names: Names; hints?: CostOptimizationHint[] }) {
  const detailed = useIsDetailed();
  const { lines, range } = spendLines(d, names);
  const bars = spendBars(d);
  const now = d.spend.now_usd;
  const s = d.series;
  const total = s ? s.spend_by_workload.reduce((n, w) => n + w.usd.reduce((a, b) => a + b, 0), 0) : 0;
  return (
    <Panel id="home-spend" title="What you spend" link={<Link to={toCost()}>Cost by workload</Link>}>
      <p className="visually-hidden">{lines.join(' ')}</p>
      <p className={css.barsCaption} aria-hidden="true">Monthly, about, at today's volume</p>
      <BarList
        label="Monthly spend, about"
        items={bars.map((b) => ({ id: b.id, label: b.label, value: b.usd, low: b.low, high: b.high, emphasis: b.id === 'now', note: b.id === 'now' ? '\u00a0' : fmtDelta(b.usd - now) }))}
        format={fmtDollars} showRange={detailed}
      />
      {range && !detailed && <ShowNumbers className={css.numbers}><p>{range}</p></ShowNumbers>}
      <SavingsHints hints={hints} id="home-hints" />
      {s ? (
        <div className={css.chartBlock}>
          <div className={css.chartHead}>
            <h3 className={css.chartTitle}>Where does your model spend go?</h3>
            <p className={css.chartFigure}><span className="num">{fmtDollars(total)}</span> <span className={css.chartFigureLabel}>in the last {fmtCount(s.days.length)} days</span></p>
          </div>
          <StackedColumns
            title="Where does your model spend go?" hideHead
            caption={`Spend per day on your provider keys, by workload, last ${fmtCount(s.days.length)} days, at each day's price.`}
            days={s.days} series={spendSeries(s)} yLabel="Dollars a day" format={fmtDollars} totalLabel="All workloads" height={200}
          />
        </div>
      ) : (
        <p className={css.quiet}>Daily spend by workload appears here once ModelSure receives your traffic continuously. <Link to={toLive()}>Traffic</Link></p>
      )}
    </Panel>
  );
}

/** Panel 3: what should I do now? One line per item: what, for which workload, when, and the action. */
export function NeedsYouPanel({ d, ctx }: { d: Dashboard; ctx: PlainCtx }) {
  const items = sortNeedsYou(d.needs_you);
  return (
    <Panel id="home-needs" title="Needs you" link={items.length ? <span className={css.countPill}>{fmtCount(items.length)}</span> : undefined}>
      {items.length ? (
        <ol className={css.tasks}>
          {items.map((i) => {
            const short = needsYouShort(i, ctx);
            const full = needsYouSentence(i, ctx);
            const due = i.due_on ? daysUntil(d.as_of, i.due_on) : null;
            return (
              <li key={i.id} className={css.task}>
                <div className={css.taskMain}>
                  <Link to={needsYouHref(i)} className={css.taskTitle} title={full.sentence}>{short.title}</Link>
                  {short.detail && <span className={css.taskDetail}>{short.detail}</span>}
                  <span className="visually-hidden">{full.sentence}</span>
                </div>
                <div className={css.taskSide}>
                  {i.due_on && due !== null ? (
                    <span className={`${css.due}${due <= 7 ? ` ${css.dueSoon}` : ''}`} title={`Due ${fmtDate(i.due_on)}`}>
                      <span className="num">{shortDay(i.due_on.slice(0, 10))}</span>
                      <span className={css.dueRel}>{relDays(due)}</span>
                    </span>
                  ) : null}
                  <Link to={needsYouHref(i)} className={css.taskAction} tabIndex={-1} aria-hidden="true">{full.action}</Link>
                </div>
              </li>
            );
          })}
        </ol>
      ) : <p className={css.quiet}>Nothing needs you right now.</p>}
    </Panel>
  );
}

/** Panel 4: what happened in the last 14 days? A timeline, dates aligned, one line each. */
export function ChangesPanel({ d, ctx }: { d: Dashboard; ctx: PlainCtx }) {
  const items = recentChanges(d.changes, d.as_of);
  return (
    <Panel id="home-changes" title="What changed" link={<span className={css.panelNote}>last 14 days</span>}>
      {items.length ? (
        <ol className={css.timeline}>
          {items.map((c) => (
            <li key={c.id} className={css.tlItem}>
              <time className={css.tlWhen} dateTime={c.at} title={longDay(c.at.slice(0, 10))}>{shortDay(c.at.slice(0, 10))}</time>
              <span className={css.tlDot} aria-hidden="true" />
              <span className={css.tlText}>{changeSentence(c, ctx)}</span>
            </li>
          ))}
        </ol>
      ) : <p className={css.quiet}>Nothing changed in the last 14 days.</p>}
    </Panel>
  );
}

const compact = (v: number) => (v >= 1000 ? `${fmtCount(Math.round(v / 100) / 10)}k` : fmtCount(v));

/** Panel 5a: is ModelSure seeing my traffic? A figure, the sampling, and the last days as columns. */
export function TrafficTile({ live, capture, series }: { live: LiveState | null; capture: CaptureSettings | null; series: Dashboard['series'] }) {
  return (
    <Panel id="home-traffic" title="Traffic today" link={<Link to={toCapture()}>Sampling</Link>} className={css.tile}>
      {live ? (
        <>
          <p className="visually-hidden">{trafficLine(live, capture)}</p>
          <div className={css.tileFigure} aria-hidden="true">
            <span className={css.tileNum}>{fmtCount(live.records_today)}</span>
            <span className={css.tileUnit}>requests</span>
          </div>
          <p className={css.tileSub} aria-hidden="true">
            <span className="num">{fmtCount(live.bodies_today)}</span> kept in full for testing
            {capture && <> · <span className="num">{fmtRate(capture.default_sample_rate)}</span> sampled</>}
          </p>
          {series && (
            <div className={css.tileChart}>
              <StackedColumns
                title="Requests per day" hideHead compact
                caption="Requests per day. The darker part is kept in full for testing."
                days={series.days} series={requestSeries(series)} yLabel="Requests a day" format={fmtCount} formatTick={compact} totalLabel="All requests" height={96}
              />
            </div>
          )}
        </>
      ) : (
        <div className={css.tileEmpty}>
          <p className={css.tileUnit}>No requests are arriving yet.</p>
          <p className={css.tileSub}>Home counts requests here once a source sends your traffic continuously. <Link to={toSources()}>Connect a source</Link></p>
        </div>
      )}
    </Panel>
  );
}

/** Panel 5b: will testing stay within budget? Used and booked on the monthly maximum. */
export function BudgetTile({ budget, next }: { budget: EvalBudget; next: LiveState['next_run'] | null }) {
  const max = budget.monthly_usd;
  const used = budget.spent_usd;
  const booked = next?.estimate.usd ?? budget.committed_usd;
  const month = budget.month ? fmtMonth(budget.month) : 'this month';
  return (
    <Panel id="home-budget" title="Testing budget" link={<Link to={toSettings('budget')}>Budget settings</Link>} className={css.tile}>
      <p className="visually-hidden">{budgetText(budget, next)}</p>
      <div className={css.tileFigure} aria-hidden="true">
        <span className={css.tileNum}>{fmtDollars(used)}</span>
        <span className={css.tileUnit}>{max !== null ? <>of <span className="num">{fmtDollars(max)}</span> in {month}</> : <>used in {month}</>}</span>
      </div>
      {max !== null && max > 0 ? (
        <div className={css.meterBlock}>
          <Meter used={used} booked={booked} max={max} label={`${fmtDollars(used)} used and ${fmtDollars(booked)} booked for the next run, of ${fmtDollars(max)}.`} />
          <ul className={css.meterKey} aria-hidden="true">
            <li><span className={`${css.swatch} ${css.swUsed}`} />used</li>
            <li><span className={`${css.swatch} ${css.swBooked}`} />booked <span className="num">{fmtDollars(booked)}</span></li>
            <li className={css.meterLeft}><span className="num">{fmtDollars(Math.max(0, max - used - booked))}</span> left</li>
          </ul>
        </div>
      ) : <p className={css.tileSub}>No monthly maximum is set.</p>}
      <dl className={css.miniFacts} aria-hidden="true">
        {next && <div><dt>Next run</dt><dd><span className="num">{longDay(next.at.slice(0, 10))}</span> · about <span className="num">{fmtDollars(next.estimate.usd)}</span></dd></div>}
        {budget.saved_by_early_stop_usd >= 1 && <div><dt>Saved by stopping early</dt><dd className="num">{fmtDollars(budget.saved_by_early_stop_usd)}</dd></div>}
        {budget.held_runs.length > 0 && <div><dt>Waiting for budget</dt><dd><span className="num">{fmtCount(budget.held_runs.length)}</span> {budget.held_runs.length === 1 ? 'run' : 'runs'}</dd></div>}
      </dl>
    </Panel>
  );
}

/** Budget tile when the scenario keeps no testing budget. */
export function BudgetTileEmpty() {
  return (
    <Panel id="home-budget" title="Testing budget" className={css.tile}>
      <div className={css.tileEmpty}>
        <p className={css.tileUnit}>No testing budget is set.</p>
        <p className={css.tileSub}>Testing runs on your provider keys. <Link to={toSettings('budget')}>Set a monthly maximum</Link></p>
      </div>
    </Panel>
  );
}
