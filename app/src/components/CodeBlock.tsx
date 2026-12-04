import { Fragment } from 'react';
import { CopyButton } from './CopyButton';

/** Line kinds the block already tells apart (no highlighter): comment, prompt, diff added and removed. */
function lineKind(l: string): 'comment' | 'prompt' | 'ins' | 'del' | undefined {
  if (/^\s*#/.test(l)) return 'comment';
  if (l.startsWith('$ ')) return 'prompt';
  if (l.startsWith('+') && !l.startsWith('+++')) return 'ins';
  if (l.startsWith('-') && !l.startsWith('---')) return 'del';
  return undefined;
}

/** Brand code block: 36 px header with title and a ghost Copy, 13/20 mono, no highlighting.
 *  Comments in --syntax-comment; the `$` prompt in --term-prompt with the command in ink;
 *  diff lines on --syntax-inserted-bg (Teal tint) / --syntax-deleted-bg (Iris tint). */
export function CodeBlock({ title, code }: { title: string; code: string }) {
  const lines = code.replace(/\n$/, '').split('\n');
  return (
    <figure className="code">
      <figcaption className="code-head">
        <span className="mono">{title}</span>
        <CopyButton text={code} />
      </figcaption>
      <pre dir="auto" tabIndex={0}>
        <code>
          {lines.map((l, i) => {
            const kind = lineKind(l);
            const nl = i < lines.length - 1 ? '\n' : '';
            if (kind === 'prompt') return <span key={i}><span className="ln-prompt">$</span>{l.slice(1)}{nl}</span>;
            return <Fragment key={i}><span className={kind ? `ln-${kind}` : undefined}>{l}</span>{nl}</Fragment>;
          })}
        </code>
      </pre>
    </figure>
  );
}
