// Nav right, Cloud only (docs/12 §5 "Inside the app"): the organisation you are looking at, the others you
// belong to, "Create organisation" and "Organisation settings". Self-hosted shows the mode label instead.
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import type { AccountStub } from '@fixtures/types';
import { useDataSource } from '../data/context';
import { toSettings } from '../lib/href';
import { Button } from './Button';
import { Dialog } from './Dialog';
import css from './NavMenu.module.css';

export interface NavMenuItem {
  key: string;
  label: ReactNode;
  /** Right-hand quiet text, e.g. the role. */
  meta?: ReactNode;
  /** Set for a choice in a group: rendered as menuitemradio. */
  checked?: boolean;
  onSelect: () => void;
  /** Draw a hairline above this item. */
  separated?: boolean;
  /** A heading line above this item (not focusable). */
  group?: string;
}

/**
 * A button that opens a small menu under it: arrow keys move, Home/End jump, Esc and a click outside close,
 * focus returns to the button. One component for the org switcher and the account menu.
 */
export function NavMenu({ label, accessibleLabel, items, align = 'end' }: {
  label: ReactNode; accessibleLabel: string; items: NavMenuItem[]; align?: 'start' | 'end';
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();

  const focusItem = (i: number) => {
    const els = menu.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]');
    if (!els?.length) return;
    els[(i + els.length) % els.length]!.focus();
  };

  useEffect(() => {
    if (!open) return;
    focusItem(Math.max(0, items.findIndex((x) => x.checked)));
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !btn.current?.contains(t)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const els = [...(menu.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
    const at = els.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); focusItem(at + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); focusItem(at - 1); }
    else if (e.key === 'Home') { e.preventDefault(); focusItem(0); }
    else if (e.key === 'End') { e.preventDefault(); focusItem(els.length - 1); }
    else if (e.key === 'Escape') { e.preventDefault(); setOpen(false); btn.current?.focus(); }
    else if (e.key === 'Tab') setOpen(false);
  };

  return (
    <div className={css.wrap}>
      <button
        ref={btn} type="button" className={css.trigger} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
        aria-label={accessibleLabel}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => { if (e.key === 'ArrowDown' && !open) { e.preventDefault(); setOpen(true); } }}
      >
        <span className={css.triggerText}>{label}</span>
        <svg className={css.caret} width="8" height="8" viewBox="0 0 8 8" aria-hidden="true"><path d="M1 2.5 4 5.5 7 2.5" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>
      </button>
      {open && (
        <div ref={menu} id={id} role="menu" tabIndex={-1} aria-label={accessibleLabel} className={`${css.menu} ${align === 'start' ? css.start : ''}`} onKeyDown={onKey}>
          {items.map((it) => (
            <div key={it.key} role="none">
              {it.group && <div className={`${css.group} ${it.separated ? css.sep : ''}`} role="presentation">{it.group}</div>}
              <button
                type="button" tabIndex={-1}
                role={it.checked === undefined ? 'menuitem' : 'menuitemradio'}
                aria-checked={it.checked === undefined ? undefined : it.checked}
                className={`${css.item} ${it.separated && !it.group ? css.sep : ''}`}
                onClick={() => { setOpen(false); btn.current?.focus(); it.onSelect(); }}
              >
                <span className={css.check} aria-hidden="true">{it.checked ? '✓' : ''}</span>
                <span className={css.itemLabel}>{it.label}</span>
                {it.meta && <span className={css.meta}>{it.meta}</span>}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const roleName = (r: string) => r[0]!.toUpperCase() + r.slice(1);

/** Cloud org switcher. `onChanged` receives the account after a switch or a new organisation. */
export function OrgSwitcher({ account, onChanged }: { account: AccountStub; onChanged: (a: AccountStub) => void }) {
  const ds = useDataSource();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const current = account.orgs.find((o) => o.id === account.current_org_id) ?? account.orgs[0];

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const a = await ds.createOrg({ name });
      onChanged(a);
      setCreating(false);
      setName('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const items: NavMenuItem[] = [
    ...account.orgs.map((o, i): NavMenuItem => ({
      key: o.id, label: o.name, meta: roleName(o.role), checked: o.id === account.current_org_id,
      group: i === 0 ? 'Organisations' : undefined,
      onSelect: () => { if (o.id !== account.current_org_id) ds.switchOrg(o.id).then(onChanged, () => {}); },
    })),
    { key: 'create', label: 'Create organisation', separated: true, onSelect: () => setCreating(true) },
    { key: 'settings', label: 'Organisation settings', onSelect: () => navigate(toSettings('organisation')) },
  ];

  return (
    <>
      <NavMenu label={current?.name ?? 'Organisation'} accessibleLabel={`Organisation: ${current?.name ?? 'none'}`} items={items} />
      <Dialog
        open={creating} onClose={() => { setCreating(false); setError(null); }} title="Create organisation"
        actions={<>
          <Button onClick={() => { setCreating(false); setError(null); }}>Cancel</Button>
          <Button variant="primary" onClick={create} disabled={busy}>Create organisation</Button>
        </>}
      >
        <form className={css.form} onSubmit={(e) => { e.preventDefault(); void create(); }}>
          <label className="field">
            <span className="field-label">Name</span>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!error} aria-describedby="org-new-hint" />
            <span className="field-hint" id="org-new-hint">{error ?? 'You are its admin. Invite members from Settings.'}</span>
          </label>
        </form>
      </Dialog>
    </>
  );
}
