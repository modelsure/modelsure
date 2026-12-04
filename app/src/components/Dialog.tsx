import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Button } from './Button';

/**
 * Modal dialog on the native <dialog>: the page behind is inert, Tab stays inside, Esc closes,
 * and focus returns to the element that opened it.
 */
export function Dialog({ open, onClose, title, children, actions }: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<Element | null>(null);
  const titleId = useId();

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      opener.current = document.activeElement;
      d.showModal();
    } else if (!open && d.open) {
      d.close();
    }
  }, [open]);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    const onDialogClose = () => {
      const el = opener.current;
      if (el instanceof HTMLElement) el.focus();
      onClose();
    };
    const onCancel = (e: Event) => { e.preventDefault(); onClose(); };
    d.addEventListener('close', onDialogClose);
    d.addEventListener('cancel', onCancel);
    return () => { d.removeEventListener('close', onDialogClose); d.removeEventListener('cancel', onCancel); };
  }, [onClose]);

  return (
    <dialog ref={ref} className="dialog" aria-labelledby={titleId}>
      {open && (
        <>
          <div className="dialog-head">
            <h2 className="dialog-title" id={titleId}>{title}</h2>
            <div className="page-actions">
              {actions}
              <Button variant="ghost" size={28} onClick={onClose}>Close</Button>
            </div>
          </div>
          <div className="dialog-body">{children}</div>
        </>
      )}
    </dialog>
  );
}
