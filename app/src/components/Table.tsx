import type { ReactNode, TdHTMLAttributes, ThHTMLAttributes, TableHTMLAttributes } from 'react';

/** Square corners, hairlines; numeric cells right-aligned and tabular. Wraps itself in a horizontal scroller. */
export function Table({ children, className = '', dense = false, ...rest }: TableHTMLAttributes<HTMLTableElement> & { dense?: boolean }) {
  return (
    <div className="tbl-wrap">
      <table className={`tbl${dense ? ' tbl-dense' : ''} ${className}`.trim()} {...rest}>{children}</table>
    </div>
  );
}

export function Th({ numeric = false, className = '', children, ...rest }: ThHTMLAttributes<HTMLTableCellElement> & { numeric?: boolean; children?: ReactNode }) {
  return <th className={`${numeric ? 'num ' : ''}${className}`.trim() || undefined} {...rest}>{children}</th>;
}

export function Td({ numeric = false, className = '', children, ...rest }: TdHTMLAttributes<HTMLTableCellElement> & { numeric?: boolean; children?: ReactNode }) {
  return <td className={`${numeric ? 'num ' : ''}${className}`.trim() || undefined} {...rest}>{children}</td>;
}
