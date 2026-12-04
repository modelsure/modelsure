// Demo strip above the Nav (build plan §6). Not product chrome: a reviewer picks a scenario, steps through
// its storyboard by deep link, and forces the loading, empty or error state. Deletable with src/demo/.
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { SCENARIO_IDS, DEFAULT_SCENARIO } from '../data/FixtureDataSource';
import { WALKTHROUGHS, currentStep, stepHref, walkthroughFor } from './walkthroughs';
import './demo.css';

const STATES = ['normal', 'loading', 'empty', 'error'] as const;

function withParam(pathname: string, search: string, hash: string, key: string, value: string | null): string {
  const p = new URLSearchParams(search);
  if (value) p.set(key, value); else p.delete(key);
  const q = p.toString().replace(/%7E/gi, '~').replace(/%2C/gi, ',').replace(/%40/gi, '@');
  return `${pathname}${q ? `?${q}` : ''}${hash}`;
}

export default function DemoBar() {
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const params = new URLSearchParams(search);
  const scenario = params.get('scenario') ?? DEFAULT_SCENARIO;
  const state = params.get('state') ?? 'normal';
  const w = walkthroughFor(scenario) ?? WALKTHROUGHS[0]!;
  const matched = currentStep(w, pathname, search);
  const last = useRef<{ id: string; i: number }>({ id: w.id, i: -1 });
  if (last.current.id !== w.id) last.current = { id: w.id, i: -1 };
  if (matched >= 0) last.current.i = matched;
  const at = last.current.i;
  const next = w.steps[at + 1];
  const prev = at > 0 ? w.steps[at - 1] : undefined;

  const [open, setOpen] = useState(false);
  const [left, setLeft] = useState(16);
  const panelId = useId();
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => { setOpen(false); }, [pathname, search]);
  useEffect(() => {
    if (!open) return;
    wrap.current?.querySelector<HTMLElement>('[aria-current="step"], .demo-steps a')?.focus();
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); button.current?.focus(); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey, true); };
  }, [open]);

  return (
    <div className="demobar" role="region" aria-label="Demo controls, not part of the product">
      <span className="demobar-tag">Demo data</span>
      <label className="demobar-field">
        <span>scenario</span>
        <select aria-label="Scenario" value={scenario} onChange={(e) => navigate(`${e.target.value === 'onboarding' ? '/signup' : '/'}?scenario=${e.target.value}${state !== 'normal' ? `&state=${state}` : ''}`)}>
          {SCENARIO_IDS.map((id) => <option key={id} value={id}>{walkthroughFor(id)?.name ?? id}</option>)}
        </select>
      </label>

      <div className="demobar-walk" ref={wrap}>
        <button ref={button} type="button" className="demobar-btn" aria-expanded={open} aria-controls={panelId} onClick={() => {
          const r = button.current?.getBoundingClientRect();
          if (r) setLeft(Math.max(16, Math.min(r.left, window.innerWidth - 576)));
          setOpen((o) => !o);
        }}>
          Walkthrough
        </button>
        <span className="demobar-step" aria-live="polite">
          {at >= 0 ? <>step {at + 1} of {w.steps.length} · {w.steps[at]!.title}{matched === -1 ? ' (left the walkthrough)' : ''}</> : <>{w.steps.length} steps</>}
        </span>
        {prev && <Link className="demobar-link" to={stepHref(w, prev)}>Previous</Link>}
        {next && <Link className="demobar-link" to={stepHref(w, next)}>{at === -1 ? 'Start' : 'Next'}</Link>}
        {open && (
          <div className="demo-pop" id={panelId} style={{ left }}>
            <p className="demo-pop-head"><b>{w.name}</b> {w.story}</p>
            <ol className="demo-steps">
              {w.steps.map((s, i) => (
                <li key={i}>
                  <Link to={stepHref(w, s)} aria-current={i === matched ? 'step' : undefined}>
                    <span className="demo-n">{i + 1}</span>
                    <span><b>{s.title}</b> <span className="demo-look">{s.look}</span></span>
                  </Link>
                </li>
              ))}
            </ol>
          </div>
        )}
      </div>

      <label className="demobar-field demobar-state">
        <span>state</span>
        <select aria-label="State" value={state} onChange={(e) => navigate(withParam(pathname, search, hash, 'state', e.target.value === 'normal' ? null : e.target.value))}>
          {STATES.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </label>
    </div>
  );
}
