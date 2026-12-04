// Appearance: System / Light / Dark. Stored in localStorage `ms-theme`; index.html applies it before paint.
export type ThemeChoice = 'system' | 'light' | 'dark';
const KEY = 'ms-theme';

export function getTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

export function setTheme(t: ThemeChoice): void {
  try {
    if (t === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, t);
  } catch { /* storage unavailable: apply for this page only */ }
  const el = document.documentElement;
  if (t === 'system') el.removeAttribute('data-theme');
  else el.setAttribute('data-theme', t);
}
