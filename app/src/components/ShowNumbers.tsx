import type { ReactNode } from 'react';
import { useDetail } from '../lib/detail';

export type ShowNumbersLabel = 'Show the numbers' | 'How this was measured';

/**
 * The numbers one step away (docs/12 §2.2.4): closed in Simple, open in Detailed. `open` forces a state.
 * Everything statistical lives in here or in <Detailed>, never removed.
 */
export function ShowNumbers({ label = 'Show the numbers', open, children, className }: {
  label?: ShowNumbersLabel; open?: boolean; children: ReactNode; className?: string;
}) {
  const { level } = useDetail();
  const isOpen = open ?? level === 'detailed';
  // Remount when the level or forced state changes so the disclosure follows the setting.
  return (
    <details key={`${level}-${String(open)}`} className={`show-numbers${className ? ` ${className}` : ''}`} open={isOpen} data-detail>
      <summary>{label}</summary>
      <div className="show-numbers-body">{children}</div>
    </details>
  );
}
