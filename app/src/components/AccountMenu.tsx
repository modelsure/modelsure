// Nav right, Cloud only (docs/12 §5): "{handle}" with Account, Display: Simple / Detailed, and Log out (stub).
import { useNavigate } from 'react-router';
import type { AccountStub } from '@fixtures/types';
import { useDetail } from '../lib/detail';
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
        // Stub: there is no session to end in this build; Log out returns to the log-in screen.
        { key: 'logout', label: 'Log out', separated: true, onSelect: () => navigate(toLogin()) },
      ]}
    />
  );
}
