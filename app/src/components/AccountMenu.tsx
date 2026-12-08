// Nav right, Cloud only (docs/12 §5): "{handle}" with Account, Display: Simple / Detailed, and Log out.
import { useNavigate } from 'react-router';
import type { AccountStub } from '@fixtures/types';
import { useDetail } from '../lib/detail';
import { isLive } from '../data/runtimeConfig';
import { toLogin, toSettings } from '../lib/href';
import { NavMenu } from './OrgSwitcher';

export function AccountMenu({ account }: { account: AccountStub }) {
  const navigate = useNavigate();
  const { level, setLevel } = useDetail();
  return (
    <NavMenu
      label={<span className="mono">{account.user.handle}</span>}
      accessibleLabel={`Account: ${account.user.handle}`}
      items={[
        { key: 'account', label: 'Account', meta: account.user.email, onSelect: () => navigate(toSettings('account')) },
        { key: 'simple', group: 'Display', separated: true, label: 'Simple', meta: 'plain sentences', checked: level === 'simple', onSelect: () => setLevel('simple') },
        { key: 'detailed', label: 'Detailed', meta: 'ranges and test cases', checked: level === 'detailed', onSelect: () => setLevel('detailed') },
        // On a Cloud server, ends the session and reloads on /login; in the demo, just goes there.
        { key: 'logout', label: 'Log out', separated: true, onSelect: () => (isLive() ? signOut() : navigate(toLogin())) },
      ]}
    />
  );
}

function signOut(): void {
  void fetch('/auth/sign-out', { method: 'POST', credentials: 'same-origin' }).finally(() => window.location.assign(toLogin()));
}
