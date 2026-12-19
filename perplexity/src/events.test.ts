import { ExecEvent, TurnAction, TurnTranslator } from './events';

const started: ExecEvent = { type: 'session.started', thread_id: 'th-1', web_url: 'https://p/th-1' };
const answer = (id: string, markdown: string): ExecEvent => ({ type: 'item.completed', item: { id, kind: 'answer_markdown', markdown } });

describe('TurnTranslator', () => {
  const cases: Array<{ name: string; events: ExecEvent[]; exit?: number | null; want: TurnAction[] }> = [
    {
      name: 'session.started reports the thread',
      events: [started],
      want: [{ kind: 'session', threadId: 'th-1', webUrl: 'https://p/th-1' }],
    },
    {
      name: 'a completed turn returns every answer item in order',
      events: [answer('a1', 'one'), answer('a2', 'two'), answer('a1', 'one, final'), { type: 'turn.completed' }],
      want: [{ kind: 'complete', result: 'one, final\n\ntwo' }],
    },
    {
      name: 'a running step is progress; a finished one is output',
      events: [
        { type: 'item.started', item: { id: 's', kind: 'step', title: 'Run tests', tool_name: 'shell', status: 'running' } },
        { type: 'item.completed', item: { id: 's', kind: 'step', title: 'Run tests', tool_name: 'shell', status: 'failed' } },
      ],
      want: [{ kind: 'progress', action: 'shell', target: 'Run tests' }, { kind: 'output', text: '[failed] Run tests' }],
    },
    {
      name: 'notes, diffs, subagents and notices are output once completed',
      events: [
        { type: 'item.updated', item: { id: 'n', kind: 'note', markdown: 'draft' } },
        { type: 'item.completed', item: { id: 'n', kind: 'note', markdown: 'plan' } },
        { type: 'item.completed', item: { id: 'd', kind: 'diff', path: 'a.ts', lines: [{ kind: 'add' }, { kind: 'add' }, { kind: 'delete' }, { kind: 'context' }] } },
        { type: 'item.completed', item: { id: 'g', kind: 'subagent', title: 'tests', url: 'https://p/x' } },
        { type: 'item.completed', item: { id: 'w', kind: 'notice', level: 'warn', code: 'c', message: 'careful' } },
      ],
      want: [
        { kind: 'output', text: 'plan' },
        { kind: 'output', text: 'Edited a.ts (+2 -1)' },
        { kind: 'output', text: 'Started agent: tests https://p/x' },
        { kind: 'output', text: '[warn] careful' },
      ],
    },
    {
      name: 'turn.failed carries the server message',
      events: [{ type: 'turn.failed', status: 'failed', error: { code: 'x', message: 'model overloaded' } }],
      want: [{ kind: 'error', message: 'model overloaded' }],
    },
    {
      name: 'turn.failed exhausted with no error means credits',
      events: [{ type: 'turn.failed', status: 'exhausted', error: null }],
      want: [{ kind: 'error', message: expect.stringContaining('credits') as unknown as string }],
    },
    {
      name: 'sign_in_required names the fix',
      events: [{ type: 'error', error: 'not signed in: run perplexity login first', code: 'sign_in_required', recovery: 'sign_in' }],
      want: [{ kind: 'error', message: expect.stringContaining('perplexity login') as unknown as string }],
    },
    {
      name: 'an unknown error code passes the CLI text through with the session link',
      events: [started, { type: 'error', error: 'boom', code: 'runtime_failed' }],
      want: [
        { kind: 'session', threadId: 'th-1', webUrl: 'https://p/th-1' },
        { kind: 'error', message: 'boom\n\nSession: https://p/th-1' },
      ],
    },
    {
      name: 'a question becomes a wait with its options',
      events: [
        { type: 'interaction.requested', interaction_id: 'i1', kind: 'questions', title: 'Q', questions: [{ prompt: 'Which?', options: [{ label: 'a' }, { label: 'b' }] }] },
        { type: 'error', code: 'interaction_required', error: 'needs input' },
      ],
      want: [{ kind: 'wait', prompt: 'Which?', result: 'Which?', options: [{ label: 'a' }, { label: 'b' }] }],
    },
    {
      name: 'an answer that asks a question waits with the answer as the prompt',
      events: [answer('a', 'Want me to push?'), { type: 'turn.awaiting_reply' }, { type: 'error', code: 'interaction_required' }],
      want: [{ kind: 'wait', prompt: 'Want me to push?', result: 'Want me to push?' }],
    },
    {
      name: 'a non-question interaction points at the web',
      events: [started, { type: 'interaction.requested', interaction_id: 'i', kind: 'connector_sign_in', title: 'Sign in to GitHub', questions: [] }],
      exit: 5,
      want: [
        { kind: 'session', threadId: 'th-1', webUrl: 'https://p/th-1' },
        { kind: 'wait', prompt: expect.stringContaining('Sign in to GitHub') as unknown as string, result: expect.stringContaining('https://p/th-1') as unknown as string },
      ],
    },
    {
      name: 'a resolved interaction no longer shapes the wait',
      events: [
        { type: 'interaction.requested', interaction_id: 'i', kind: 'questions', title: 'Q', questions: [{ prompt: 'Which?' }] },
        { type: 'interaction.resolved', interaction_id: 'i', resolution: 'settled', by: 'elsewhere' },
        answer('a', 'Proceed?'), { type: 'turn.awaiting_reply' },
      ],
      exit: 5,
      want: [{ kind: 'wait', prompt: 'Proceed?', result: 'Proceed?' }],
    },
    {
      name: 'turn.cancelled ends the turn and ignores later events',
      events: [{ type: 'turn.cancelled', by: 'exec' }, { type: 'turn.completed' }],
      exit: 130,
      want: [{ kind: 'error', message: 'The Perplexity turn was cancelled.' }],
    },
    {
      name: 'a clean exit with no end event completes with the answer',
      events: [answer('a', 'done')],
      exit: 0,
      want: [{ kind: 'complete', result: 'done' }],
    },
    {
      name: 'exit 9 with no event explains credits',
      events: [],
      exit: 9,
      want: [{ kind: 'error', message: expect.stringContaining('credits') as unknown as string }],
    },
    {
      name: 'an unknown exit status is reported as such',
      events: [],
      exit: 42,
      want: [{ kind: 'error', message: 'Perplexity exited with status 42.' }],
    },
    {
      name: 'unknown event types and item kinds are ignored',
      events: [{ type: 'turn.usage', credits: 1 }, { type: 'item.completed', item: { id: 'x', kind: 'sources', sources: [] } }],
      want: [],
    },
  ];

  it.each(cases)('$name', ({ events, exit, want }) => {
    const t = new TurnTranslator();
    const got = events.flatMap((e) => t.handle(e));
    if (exit !== undefined) got.push(...t.finish(exit));
    expect(got).toEqual(want);
  });

  it('finish after an end event adds nothing', () => {
    const t = new TurnTranslator();
    t.handle({ type: 'turn.completed' });
    expect(t.finish(1)).toEqual([]);
  });
});
