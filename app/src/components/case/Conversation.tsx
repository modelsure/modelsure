import type { Case, ToolSchema } from '@fixtures/types';
import { formatOutput } from './formatOutput';
import { Collapsible } from './Collapsible';

type Message = Case['messages'][number];

function roleLabel(m: Message, tool?: string): string {
  if (m.role === 'user') return 'User';
  if (m.role === 'tool') return m.tool_call_id ? `Tool result · ${m.tool_call_id}` : 'Tool result';
  return tool ? `Assistant · tool call ${tool}` : 'Assistant';
}

function MessageRow({ m }: { m: Message }) {
  const f = formatOutput(m.content);
  return (
    <li className={`msg msg-${m.role}`}>
      <div className="msg-role">{roleLabel(m, f.kind === 'tool_call' ? f.tool : undefined)}</div>
      <pre className={`msg-body${f.kind === 'text' ? ' msg-prose' : ''}`} dir="auto">{f.text}</pre>
    </li>
  );
}

/**
 * The case input: every message, in order. Earlier messages fold away behind a count; the last `open`
 * (default two) stay open, since those are what the outputs answer.
 */
export function Conversation({ messages, open = 2 }: { messages: Message[]; open?: number }) {
  const keep = messages.length > open + 1 ? open : messages.length;
  const early = messages.slice(0, messages.length - keep);
  const late = messages.slice(messages.length - keep);
  return (
    <div className="convo">
      {early.length > 0 && (
        <Collapsible title={`Earlier messages`} meta={<span className="num">{early.length}</span>}>
          <ol className="msgs">{early.map((m, i) => <MessageRow key={i} m={m} />)}</ol>
        </Collapsible>
      )}
      <ol className="msgs" start={early.length + 1}>{late.map((m, i) => <MessageRow key={i} m={m} />)}</ol>
    </div>
  );
}

/** System prompt and tool schemas, both folded by default. */
export function BenchContext({ systemPrompt, tools, defaultOpen = false }: { systemPrompt: string; tools: ToolSchema[] | null; defaultOpen?: boolean }) {
  return (
    <div className="bench-context">
      <Collapsible title="System prompt" meta={<span className="num">{systemPrompt.length.toLocaleString('en-US')} characters</span>} defaultOpen={defaultOpen}>
        <pre className="msg-body msg-prose" dir="auto">{systemPrompt}</pre>
      </Collapsible>
      {tools && tools.length > 0 && (
        <Collapsible title="Tool schemas" meta={<span className="mono">{tools.map((t) => t.name).join(' · ')}</span>}>
          <ul className="tools">
            {tools.map((t) => (
              <li key={t.name}>
                <div className="tool-name"><span className="mono">{t.name}</span> <span className="muted">{t.description}</span></div>
                <pre className="msg-body">{JSON.stringify(t.input_schema, null, 2)}</pre>
              </li>
            ))}
          </ul>
        </Collapsible>
      )}
    </div>
  );
}
