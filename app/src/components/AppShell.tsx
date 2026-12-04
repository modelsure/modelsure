import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { Nav } from './Nav';
import { EmptyState } from './EmptyState';
import { useScenario, useSession } from '../data/context';
import { unavailableText } from '../data/FixtureDataSource';
import { isReviewer } from '../lib/roles';
import { toReview } from '../lib/href';
// Demo strip (A2). Deletable: remove this import and the line below, then delete src/demo/.
import DemoBar from '../demo/DemoBar';
import { isLive } from '../data/runtimeConfig';

// The demo strip switches scenarios, so it only belongs on demo data, never on a real server.
const SHOW_DEMO = import.meta.env.VITE_DEMO !== '0' && !isLive();

/** DemoBar slot above a 48 px Nav, then full-width main. */
export function AppShell({ children }: { children: ReactNode }) {
  return (
    <div className="shell">
      <a className="skip-link" href="#main">Skip to content</a>
      {SHOW_DEMO && <DemoBar />}
      <Nav />
      <main id="main" className="shell-main" tabIndex={-1}><Gate>{children}</Gate></main>
    </div>
  );
}

/** A scenario whose fixture is not in this build shows one line instead of the page (also used by OnboardingShell). */
export function ScenarioGate({ children }: { children: ReactNode }) {
  const scenario = useScenario();
  if (!scenario.available) {
    return (
      <div className="page">
        <h1 className="page-title">Scenario not available</h1>
        <EmptyState>{unavailableText(scenario.id)}</EmptyState>
      </div>
    );
  }
  return <>{children}</>;
}

/** A scenario whose fixture is not in this build, and a reviewer outside Review, see one line instead of the page. */
function Gate({ children }: { children: ReactNode }) {
  return <ScenarioGate><ReviewerGate>{children}</ReviewerGate></ScenarioGate>;
}

function ReviewerGate({ children }: { children: ReactNode }) {
  const session = useSession();
  const { pathname } = useLocation();
  const m = session.data?.member;
  const inReview = pathname === '/review' || pathname.startsWith('/review/') || pathname.startsWith('/label');
  if (m && isReviewer(m.role) && !inReview && !pathname.startsWith('/_gallery')) {
    return (
      <div className="page">
        <h1 className="page-title">Review only</h1>
        <EmptyState>Your access covers review. Ask {m.invited_by} for more. <Link to={toReview()}>Open your review queue</Link>.</EmptyState>
      </div>
    );
  }
  return <>{children}</>;
}
