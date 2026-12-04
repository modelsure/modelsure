import { Link, useSearchParams } from 'react-router';
import type { Agreement, Bench, CurationAction, Rubric } from '@fixtures/types';
import type { DataSource } from '../../data/DataSource';
import { useData } from '../../data/useData';
import { Button } from '../../components/Button';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { Proportion } from '../../components/Proportion';
import { SkeletonRows } from '../../components/SkeletonRows';
import { ShowNumbers } from '../../components/ShowNumbers';
import { Term } from '../../components/Term';
import { CURATION_TEXT } from '../../components/review';
import { fmtCount, plural } from '../../lib/format';
import { caseNoOf, toAgreement, toCase, toCuration, toRubrics } from '../../lib/href';
import { useTitle } from '../../lib/useTitle';
import { BenchPicker } from './BenchPicker';
import { reviewBenches, type BenchChoice } from './reviewBenches';
import { NotForReviewers, ReviewHead } from './ReviewNav';
import { HUMAN_WORD, caseReview, criteriaText, curationFor, judgeAgreement } from './reviewModel';

interface AgreementData { benches: BenchChoice[]; bench: Bench | null; agreement: Agreement | null; rubric: Rubric | null; curation: CurationAction[] }

async function loadAgreement(ds: DataSource, want: string | null): Promise<AgreementData> {
  const benches = await reviewBenches(ds, async (id) => !!(await ds.getAgreement(id)));
  const id = want ?? benches[0]?.id;
  if (!id) return { benches, bench: null, agreement: null, rubric: null, curation: [] };
  const bench = await ds.getBench(id);
  const [agreement, rubric, curation] = await Promise.all([ds.getAgreement(id), ds.getRubric(bench.workload_id), ds.listCuration(id)]);
  return { benches: benches.some((b) => b.id === id) ? benches : [...benches, { id, workloadId: bench.workload_id, note: '' }], bench, agreement, rubric, curation };
}

/** `/review/agreement?bench=`: can the reviewers' reviews be trusted (spec §3.3). */
export default function AgreementScreen() {
  return <NotForReviewers title="Agreement"><AgreementView /></NotForReviewers>;
}

function AgreementView() {
  const [params] = useSearchParams();
  const want = params.get('bench');
  useTitle('Agreement · Review');
  const res = useData((ds) => loadAgreement(ds, want), [want]);
  const d = res.data;
  const a = d?.agreement ?? null;
  const first = a?.disagreements[0];
  const caseHref = (caseId: string, contenderId: string) => (d?.bench ? toCase(d.bench.workload_id, contenderId, caseNoOf(caseId)) : '');
  const contenderOf = (caseId: string) => d?.bench?.labels.find((l) => l.case_id === caseId)?.contender_id ?? '';

  let body;
  if (res.status === 'error') body = <ErrorLine>{res.error?.message}</ErrorLine>;
  else if (!d) body = <div className="section"><SkeletonRows rows={5} rowH={40} label="Loading agreement" /></div>;
  else if (!d.bench) body = <EmptyState>No double review yet. Set a double-review share in the review guidelines.</EmptyState>;
  else {
    const judge = judgeAgreement(d.bench.labels);
    body = (
      <>
        <BenchPicker benches={d.benches} value={d.bench.id} href={(id) => toAgreement(id)} />
        {!a ? (
          <EmptyState>No double review yet. Set a double-review share in the <Link to={toRubrics(d.bench.workload_id)}>review guidelines</Link>.</EmptyState>
        ) : (
          <>
            <dl className="agree-figure">
              <div>
                <dt>Reviewer agreement</dt>
                <dd><Proportion pct={a.pct} low={a.ci95_low} high={a.ci95_high} n={a.double_reviewed} agreed={a.agreed} /></dd>
              </div>
              <div>
                <dt>Double-reviewed</dt>
                <dd><span className="num">{fmtCount(a.agreed)}</span> of <span className="num">{fmtCount(a.double_reviewed)}</span> agreed</dd>
              </div>
              <div>
                <dt><Term id="ai_judge" /> and first reviewer</dt>
                <dd>{judge ? <Proportion pct={judge.pct} low={judge.low} high={judge.high} n={judge.n} /> : <span className="subtle">no reviews</span>}</dd>
              </div>
              <div>
                <dt>Review guidelines</dt>
                <dd><Link to={toRubrics(d.bench.workload_id)}>v{a.rubric_version}</Link></dd>
              </div>
            </dl>
            <ul className="notes note">
              <li>Agreement is the share of double-reviewed cases where both reviewers made the same choice: A, B or tie.</li>
              <li>Only the first reviewer's <Term id="review" /> corrects the AI judge. The second is used here and nowhere else.</li>
            </ul>
            <ShowNumbers>
              <p>On {fmtCount(a.double_reviewed)} double-reviewed cases the likely range is wide; more double review narrows it. Answers are not recomputed here.</p>
              <p>Ranges here are 95% Wilson ranges on the share that agreed.</p>
            </ShowNumbers>

            <section className="section" aria-labelledby="dis-title">
              <div className="section-head">
                <h2 className="section-title" id="dis-title">Disagreements <span className="subtle num">{a.disagreements.length}</span></h2>
                <span className="note">Each opens the case. Settle one with a correction, or by tightening the review guidelines.</span>
              </div>
              {a.disagreements.length === 0 ? <p className="muted">The reviewers agreed on every double-reviewed case.</p> : (
                <div className="tbl-wrap">
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th scope="col">Case</th>
                        <th scope="col">First reviewer</th>
                        <th scope="col">Second reviewer</th>
                        <th scope="col">Criteria ticked</th>
                        <th scope="col">Correction</th>
                      </tr>
                    </thead>
                    <tbody>
                      {a.disagreements.map((x) => {
                        const r = caseReview(d.bench!, x.case_id);
                        const cur = curationFor(d.curation, x.case_id).at(-1);
                        const ca = criteriaText(r.first?.criteria, d.rubric);
                        const cb = criteriaText(r.second?.criteria, d.rubric);
                        return (
                          <tr key={x.case_id}>
                            <td><Link className="mono" to={caseHref(x.case_id, contenderOf(x.case_id))}>{caseNoOf(x.case_id)}</Link></td>
                            <td><span className="mono">{x.a.reviewer}</span><div>{HUMAN_WORD[x.a.human]}</div></td>
                            <td><span className="mono">{x.b.reviewer}</span><div>{HUMAN_WORD[x.b.human]}</div></td>
                            <td>
                              {ca.length || cb.length ? (
                                <ul className="dis-crit">
                                  {ca.map((q) => <li key={`a${q}`}>first: {q}</li>)}
                                  {cb.map((q) => <li key={`b${q}`}>second: {q}</li>)}
                                </ul>
                              ) : <span className="subtle">none</span>}
                            </td>
                            <td>{cur ? <Link to={toCuration(d.bench!.id)}>{CURATION_TEXT[cur.action]}</Link> : <span className="subtle">none</span>}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      </>
    );
  }

  return (
    <div className="page review-page">
      <ReviewHead title="Agreement" current={2}
        meta={a ? <>{plural(a.double_reviewed, 'double-reviewed case')}<span className="sep">·</span>review guidelines v{a.rubric_version}</> : 'Can the reviewers\' choices be trusted?'}
        actions={first && d?.bench ? <Button variant="primary" href={caseHref(first.case_id, contenderOf(first.case_id))}>Open disagreements</Button> : undefined} />
      {body}
    </div>
  );
}
