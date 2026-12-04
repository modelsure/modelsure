import type { ReactNode } from 'react';
import { useDetail } from '../lib/detail';

/** Children shown only in Detailed (docs/12 §2.2). `simple` is what Simple shows in their place, if anything. */
export function Detailed({ children, simple = null }: { children: ReactNode; simple?: ReactNode }) {
  const { level } = useDetail();
  return <>{level === 'detailed' ? children : simple}</>;
}

/** Children shown only in Simple. */
export function SimpleOnly({ children }: { children: ReactNode }) {
  const { level } = useDetail();
  return <>{level === 'simple' ? children : null}</>;
}
