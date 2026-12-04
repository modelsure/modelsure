import type { ReactNode } from 'react';

/** Plain text. Put commands in <code>. */
export function EmptyState({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

/** An error written as the fix. Rendered in --fg, never red (red means don't switch). */
export function ErrorLine({ children }: { children: ReactNode }) {
  return <div className="error-line" role="alert">{children}</div>;
}
