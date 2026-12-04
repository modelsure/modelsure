import { useEffect } from 'react';

/** Sets the document title as `<title> · ModelSure`. */
export function useTitle(title: string): void {
  useEffect(() => {
    document.title = title ? `${title} · ModelSure` : 'ModelSure';
  }, [title]);
}
