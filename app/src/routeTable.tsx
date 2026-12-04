// The route table (the browser router is made in routes.ts). Route components live beside the table; Fast Refresh reloads this file in full, which is fine here.
/* eslint-disable react-refresh/only-export-components */
import { Navigate, Outlet, ScrollRestoration, useLocation, useParams, useRouteError, type RouteObject } from 'react-router';
import { DataProvider } from './data/context';
import { AppShell } from './components/AppShell';
import { ErrorLine } from './components/EmptyState';
import { toHome } from './lib/href';
import HomeScreen from './screens/home/HomeScreen';
import { AuthScreen, CheckEmailScreen } from './screens/account';
import { WelcomeIndex, WelcomeScreen } from './screens/onboarding';
import VerdictsScreen from './screens/matrix/VerdictsScreen';
import CostScreen from './screens/matrix/CostScreen';
import WatchScreen from './screens/matrix/WatchScreen';
import CasesScreen from './screens/cases/CasesScreen';
import QueueScreen from './screens/review/QueueScreen';
import ReviewSession from './screens/review/ReviewSession';
import RubricsScreen from './screens/review/RubricsScreen';
import AgreementScreen from './screens/review/AgreementScreen';
import CurationScreen from './screens/review/CurationScreen';
import SourcesScreen from './screens/sources/SourcesScreen';
import LiveScreen from './screens/sources/LiveScreen';
import CaptureScreen from './screens/sources/CaptureScreen';
import ConnectScreen from './screens/sources/ConnectScreen';
import WorkloadScreen from './screens/sources/WorkloadScreen';
import SettingsScreen from './screens/settings/SettingsScreen';
import NotFound from './screens/NotFound';
import Gallery from './screens/Gallery';

function Providers() {
  return (
    <DataProvider>
      <Outlet />
      <ScrollRestoration />
    </DataProvider>
  );
}

function Root() {
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}

function RouteError() {
  const err = useRouteError();
  const msg = err instanceof Error ? err.message : 'This page could not be shown. Reload it, or open Home.';
  return (
    <div className="page">
      <h1 className="page-title">Something on this page did not load</h1>
      <ErrorLine>{msg}</ErrorLine>
    </div>
  );
}

/** `/home` and `/welcome` without a step: Home, which itself sends a Cloud org without results to its open step. */
function ToHome() {
  return <Navigate to={toHome()} replace />;
}

/** `/label` and `/label/:benchId` moved to Review (spec §3.1); the whole query is kept. */
function LabelRedirect() {
  const { benchId } = useParams();
  const { search, hash } = useLocation();
  return <Navigate to={`${benchId ? `/review/${encodeURIComponent(benchId)}` : '/review'}${search}${hash}`} replace />;
}

export const routes: RouteObject[] = [
  {
    element: <Providers />,
    errorElement: <RouteError />,
    children: [
      // The Cloud flow (docs/12 §5): its own shell, no nav. Self-hosted runs the /welcome steps inside the app shell.
      {
        errorElement: <RouteError />,
        children: [
          { path: '/signup', element: <AuthScreen intent="create" /> },
          { path: '/login', element: <AuthScreen intent="log_in" /> },
          { path: '/check-email', element: <CheckEmailScreen /> },
          { path: '/welcome', element: <WelcomeIndex /> },
          { path: '/welcome/:step', element: <WelcomeScreen /> },
        ],
      },
      {
        element: <Root />,
        errorElement: <RouteError />,
        children: [{
        // Errors inside a screen render inside the shell, nav included.
        errorElement: <RouteError />,
        children: [
          { path: '/', element: <HomeScreen /> },
          { path: '/home', element: <ToHome /> },
          { path: '/matrix', element: <VerdictsScreen /> },
          { path: '/matrix/cost', element: <CostScreen /> },
          { path: '/matrix/watch', element: <WatchScreen /> },
          { path: '/cases', element: <CasesScreen /> },
          { path: '/cases/:workloadId/:contenderId/:caseNo?', element: <CasesScreen /> },
          { path: '/review', element: <QueueScreen /> },
          { path: '/review/rubrics', element: <RubricsScreen /> },
          { path: '/review/rubrics/:workloadId', element: <RubricsScreen /> },
          { path: '/review/agreement', element: <AgreementScreen /> },
          { path: '/review/curation', element: <CurationScreen /> },
          { path: '/review/:benchId', element: <ReviewSession /> },
          { path: '/label', element: <LabelRedirect /> },
          { path: '/label/:benchId', element: <LabelRedirect /> },
          { path: '/sources', element: <SourcesScreen /> },
          { path: '/sources/live', element: <LiveScreen /> },
          { path: '/sources/capture', element: <CaptureScreen /> },
          { path: '/sources/connect', element: <ConnectScreen /> },
          { path: '/sources/:workloadId', element: <WorkloadScreen /> },
          { path: '/settings', element: <SettingsScreen /> },
          // Internal component gallery for development; not linked from the product.
          ...(import.meta.env.DEV ? [{ path: '/_gallery', element: <Gallery /> }] : []),
          { path: '*', element: <NotFound /> },
        ],
        }],
      },
    ],
  },
];

