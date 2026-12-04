import { useEffect, useRef, useState } from 'react';
import { Button } from './Button';

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for non-secure contexts (e.g. `modelsure serve` on a LAN address).
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

/** Ghost "Copy"; reads "Copied" for 1.5 s. `text` may be a function for content fetched on click. */
export function CopyButton({ text, label = 'Copy', variant = 'ghost', size = 28 }: {
  text: string | (() => Promise<string>);
  label?: string;
  variant?: 'primary' | 'secondary' | 'ghost';
  size?: 28 | 32 | 40;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const onClick = async () => {
    let ok = false;
    try {
      ok = await writeClipboard(typeof text === 'string' ? text : await text());
    } catch {
      ok = false;
    }
    setState(ok ? 'copied' : 'failed');
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), 1500);
  };

  return (
    <Button variant={variant} size={size} onClick={onClick} aria-live="polite">
      {state === 'copied' ? 'Copied' : state === 'failed' ? 'Select and copy' : label}
    </Button>
  );
}
