import type { ReactNode } from 'react';

/** Native <details>: keyboard and screen reader behaviour for free. The chevron is the one allowed glyph. */
export function Collapsible({ title, meta, defaultOpen = false, children, className = '' }: {
  title: ReactNode;
  meta?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <details className={`collapsible ${className}`.trim()} open={defaultOpen || undefined}>
      <summary>
        <svg className="chev" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M3 1.5 6.5 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
        <span className="collapsible-title">{title}</span>
        {meta && <span className="collapsible-meta">{meta}</span>}
      </summary>
      <div className="collapsible-body">{children}</div>
    </details>
  );
}
