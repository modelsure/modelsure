import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Link } from 'react-router';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost';
export type ButtonSize = 28 | 32 | 40;

type Props = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Renders an in-app link styled as a button. */
  href?: string;
  type?: 'button' | 'submit' | 'reset';
  children: ReactNode;
};

/** Brand §6. One primary per view. Destructive actions are secondary with an explicit label, never red. */
export function Button({ variant = 'secondary', size = 32, href, className = '', type = 'button', children, ...rest }: Props) {
  const cls = `btn btn-${variant}${size === 32 ? '' : ` btn-${size}`} ${className}`.trim();
  if (href) return <Link to={href} className={cls}>{children}</Link>;
  return <button type={type} className={cls} {...rest}>{children}</button>;
}
