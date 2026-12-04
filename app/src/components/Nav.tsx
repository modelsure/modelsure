import { useEffect, useState } from 'react';
import { Link, NavLink, useLocation } from 'react-router';
import wordmark from '@brand/logo/wordmark.svg?raw';
import type { AccountStub } from '@fixtures/types';
import { useSession } from '../data/context';
import { useAccount } from '../data/hooks';
import { isReviewer } from '../lib/roles';
import { toCompare, toHome, toReview, toSettings, toTraffic } from '../lib/href';
import { modeLabelText } from '../lib/mode';
import { OrgSwitcher } from './OrgSwitcher';
import { AccountMenu } from './AccountMenu';

/**
 * The four places (docs/12 §6.1): Home · Compare · Review · Traffic. URLs are unchanged: Compare is `/matrix*`
 * (Cases is reached from a result and counts as Compare), Traffic is `/sources*`. A reviewer sees Review only.
 */
const PLACES = [
  { label: 'Home', to: () => toHome(), reviewer: false, match: (p: string) => p === '/' },
  { label: 'Compare', to: () => toCompare(), reviewer: false, match: (p: string) => p.startsWith('/matrix') || p.startsWith('/cases') },
  { label: 'Review', to: () => toReview(), reviewer: true, match: (p: string) => p.startsWith('/review') || p.startsWith('/label') },
  { label: 'Traffic', to: () => toTraffic(), reviewer: false, match: (p: string) => p.startsWith('/sources') },
];

/** Cloud: org switcher and account menu. The account is refetched after a switch or a new organisation. */
function CloudRight({ reviewer }: { reviewer: boolean }) {
  const res = useAccount();
  const [account, setAccount] = useState<AccountStub | null>(null);
  useEffect(() => { if (res.data !== undefined) setAccount(res.data); }, [res.data]);
  if (!account) return null;
  return (
    <>
      <OrgSwitcher account={account} onChanged={setAccount} />
      {!reviewer && <NavLink to={toSettings()} className="nav-link">Settings</NavLink>}
      <AccountMenu account={account} />
    </>
  );
}

export function Nav() {
  const session = useSession();
  const { pathname } = useLocation();
  const reviewer = !!session.data && isReviewer(session.data.member.role);
  const places = reviewer ? PLACES.filter((p) => p.reviewer) : PLACES;
  const d = session.data?.deployment;
  return (
    <header className="nav">
      <Link to={reviewer ? toReview() : toHome()} className="nav-brand" aria-label={reviewer ? 'ModelSure, Review' : 'ModelSure, Home'} dangerouslySetInnerHTML={{ __html: wordmark }} />
      <nav className="nav-links" aria-label="Main">
        {places.map((p) => (
          // aria-current from the place's own rule: Compare stays current on Cost, Watch and Cases.
          <Link key={p.label} to={p.to()} className="nav-link" aria-current={p.match(pathname) ? 'page' : undefined}>{p.label}</Link>
        ))}
      </nav>
      <span className="nav-spacer" />
      {d?.mode === 'cloud' && <CloudRight reviewer={reviewer} />}
      {d && d.mode !== 'cloud' && (
        <>
          <span className="mode-label">{modeLabelText(d, '')}</span>
          {!reviewer && <NavLink to={toSettings()} className="nav-link">Settings</NavLink>}
        </>
      )}
    </header>
  );
}
