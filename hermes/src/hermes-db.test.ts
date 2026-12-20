import { decodeContent, getMessages, listSessions, pageMessages, sessionSnapshot, visibleMessages, type VisibleMessage } from './hermes-db';
import { TestStore, type MessageSeed } from './test-store';

let store: TestStore;

beforeEach(() => {
  store = new TestStore();
  process.env.HERMES_HOME = store.home;
});

afterEach(() => {
  store.close();
  delete process.env.HERMES_HOME;
});

describe('listSessions', () => {
  const cases: Array<{ name: string; seed: (s: TestStore) => void; want: string[] }> = [
    {
      name: 'lists a CLI session with a visible message',
      seed: (s) => s.session({ id: 'a' }).message({ session: 'a', role: 'user', content: 'hi', timestamp: 1 }),
      want: ['a'],
    },
    {
      name: 'lists a cmdctrl-sourced session',
      seed: (s) => s.session({ id: 'a', source: 'cmdctrl' }).message({ session: 'a', role: 'user', content: 'hi', timestamp: 1 }),
      want: ['a'],
    },
    ...[
      { source: 'tool', want: [] as string[] },
      { source: 'oneshot', want: ['a'] },
      { source: 'kanban', want: ['a'] },
    ].map(({ source, want }) => ({
      name: `${want.length ? 'lists' : 'hides'} the ${source} source`,
      seed: (s: TestStore) => s.session({ id: 'a', source }).message({ session: 'a', role: 'user', content: 'hi', timestamp: 1 }),
      want,
    })),
    ...[
      { name: 'hides a sub-agent child', child: {}, want: ['root'] },
      { name: 'lists a reset child by marker', child: { modelConfig: '{"_reset_from":"root"}' }, want: ['child', 'root'] },
      { name: 'lists a branch child by marker', child: { modelConfig: '{"_branched_from":"root"}' }, want: ['child', 'root'] },
      { name: 'tolerates an invalid model_config', child: { modelConfig: 'not json' }, want: ['root'] },
      { name: 'lists a child started after its parent branched', parent: { endReason: 'branched', endedAt: 5 }, child: { startedAt: 6 }, want: ['child', 'root'] },
      { name: 'hides a child started before its parent branched', parent: { endReason: 'branched', endedAt: 5 }, child: { startedAt: 4 }, want: ['root'] },
      { name: 'lists a legacy reset child on the same routing key', parent: { endReason: 'daily', sessionKey: 'k' }, child: { sessionKey: 'k' }, want: ['child', 'root'] },
      { name: 'hides a reset-ended parent\'s child on another routing key', parent: { endReason: 'idle', sessionKey: 'k' }, child: { sessionKey: 'j' }, want: ['root'] },
      { name: 'hides a reset-ended parent\'s child without a routing key', parent: { endReason: 'idle', sessionKey: '' }, child: { sessionKey: '' }, want: ['root'] },
      { name: 'hides a compression continuation', parent: { endReason: 'compression', sessionKey: 'k' }, child: { sessionKey: 'k' }, want: ['root'] },
    ].map(({ name, parent = {}, child, want }) => ({
      name,
      seed: (s: TestStore) =>
        s.session({ id: 'root', startedAt: 1, ...parent }).message({ session: 'root', role: 'user', content: 'hi', timestamp: 1 })
          .session({ id: 'child', parent: 'root', ...child }).message({ session: 'child', role: 'user', content: 'hi', timestamp: 2 }),
      want,
    })),
    {
      name: 'hides archived and hidden sessions',
      seed: (s) =>
        s.session({ id: 'arch', archived: 1 }).message({ session: 'arch', role: 'user', content: 'hi', timestamp: 1 })
          .session({ id: 'hid', hidden: 1 }).message({ session: 'hid', role: 'user', content: 'hi', timestamp: 1 }),
      want: [],
    },
    {
      name: 'hides a session whose only messages are tool rows, inactive, or blank',
      seed: (s) =>
        s.session({ id: 'a' })
          .message({ session: 'a', role: 'tool', content: 'output', timestamp: 1 })
          .message({ session: 'a', role: 'user', content: 'gone', timestamp: 2, active: 0 })
          .message({ session: 'a', role: 'assistant', content: '   ', timestamp: 3 })
          .message({ session: 'a', role: 'assistant', content: null, timestamp: 4 }),
      want: [],
    },
    {
      name: 'orders by last visible message, newest first',
      seed: (s) =>
        s.session({ id: 'old', startedAt: 10 }).message({ session: 'old', role: 'user', content: 'x', timestamp: 50 })
          .session({ id: 'new', startedAt: 5 }).message({ session: 'new', role: 'user', content: 'x', timestamp: 90 }),
      want: ['new', 'old'],
    },
  ];

  it.each(cases)('$name', ({ seed, want }) => {
    seed(store);
    expect(listSessions().map((r) => r.id)).toEqual(want);
  });

  it('aggregates counts, first and last messages', () => {
    store
      .session({ id: 'a', title: 'T', cwd: '/p', gitRepoRoot: '/g', startedAt: 7 })
      .message({ session: 'a', role: 'user', content: 'first', timestamp: 8 })
      .message({ session: 'a', role: 'tool', content: 'noise', timestamp: 9 })
      .message({ session: 'a', role: 'assistant', content: 'last', timestamp: 10 });
    expect(listSessions()).toEqual([
      {
        id: 'a', title: 'T', cwd: '/p', gitRepoRoot: '/g', startedAt: 7, messageCount: 2,
        firstMessage: 'first', lastMessage: 'last', lastMessageAt: 10,
      },
    ]);
  });

  it('returns nothing when the store does not exist', () => {
    process.env.HERMES_HOME = '/nonexistent/hermes';
    expect(listSessions()).toEqual([]);
  });
});

describe('visibleMessages', () => {
  it('keeps active user and assistant text, in order, with stable uuids', () => {
    store
      .session({ id: 's' })
      .message({ session: 's', role: 'user', content: ' q ', timestamp: 1, uid: 'u-1' })
      .message({ session: 's', role: 'assistant', content: null, timestamp: 2 })
      .message({ session: 's', role: 'tool', content: 'result', timestamp: 3 })
      .message({ session: 's', role: 'assistant', content: 'a', timestamp: 4 })
      .message({ session: 's', role: 'user', content: 'rewound', timestamp: 5, active: 0 });
    expect(visibleMessages('s')).toEqual([
      { uuid: 'u-1', role: 'USER', content: 'q', timestamp: new Date(1000).toISOString() },
      { uuid: '4', role: 'AGENT', content: 'a', timestamp: new Date(4000).toISOString() },
    ]);
  });
});

describe('visibleMessages after compaction', () => {
  // Hermes compacts in place: earlier turns become compacted=1, a model-only
  // summary row goes live, and the protected tail is copied as fresh active rows
  // sharing the original's display_order.
  const compacted = (s: TestStore) =>
    s.session({ id: 's' })
      .message({ session: 's', role: 'user', content: 'q1', timestamp: 1, uid: 'u1', active: 0, compacted: 1, displayOrder: 1 })
      .message({ session: 's', role: 'assistant', content: 'a1', timestamp: 2, uid: 'u2', active: 0, compacted: 1, displayOrder: 2 })
      .message({ session: 's', role: 'user', content: 'q2', timestamp: 3, uid: 'u3', active: 0, compacted: 1, displayOrder: 3 })
      .message({ session: 's', role: 'user', content: '[CONTEXT COMPACTION] summary', timestamp: 4, compressedSummary: 1 })
      .message({ session: 's', role: 'user', content: 'model note', timestamp: 4, displayMetadata: '{"model_only":true}' })
      .message({ session: 's', role: 'user', content: 'q2', timestamp: 3, uid: 'u3-copy', displayOrder: 3 })
      .message({ session: 's', role: 'assistant', content: 'a2', timestamp: 5, uid: 'u5', displayOrder: 4 });

  it('shows the conversation once, in order, without model-only rows', () => {
    compacted(store);
    expect(visibleMessages('s').map((m) => `${m.uuid}:${m.content}`)).toEqual(['u1:q1', 'u2:a1', 'u3:q2', 'u5:a2']);
  });

  it('counts each displayed message once in the listing', () => {
    compacted(store);
    expect(listSessions()[0]).toMatchObject({ messageCount: 4, firstMessage: 'q1', lastMessage: 'a2' });
  });

  it('drops rows that are neither live nor compacted', () => {
    store.session({ id: 's' }).message({ session: 's', role: 'user', content: 'rewound', timestamp: 1, active: 0 });
    expect(visibleMessages('s')).toEqual([]);
  });
});

describe('sessionSnapshot settled', () => {
  const cases: Array<{ name: string; rows: Array<Partial<MessageSeed>>; want: boolean }> = [
    { name: 'a plain reply ends the turn', rows: [{ role: 'user' }, { role: 'assistant' }], want: true },
    { name: 'a reply with an empty tool list ends the turn', rows: [{ role: 'assistant', toolCalls: '[]' }], want: true },
    { name: 'a reply carrying tool calls does not', rows: [{ role: 'assistant', toolCalls: '[{"id":"c1"}]' }], want: false },
    { name: 'a tool result does not', rows: [{ role: 'assistant', toolCalls: '[{"id":"c1"}]' }, { role: 'tool' }], want: false },
    { name: 'a fresh prompt does not', rows: [{ role: 'assistant' }, { role: 'user' }], want: false },
    { name: 'skips a rewound row', rows: [{ role: 'assistant' }, { role: 'user', active: 0 }], want: true },
    { name: 'skips a compaction summary', rows: [{ role: 'assistant' }, { role: 'user', compressedSummary: 1 }], want: true },
    { name: 'skips a model-only note', rows: [{ role: 'assistant' }, { role: 'user', displayMetadata: '{"model_only":true}' }], want: true },
    { name: 'an empty session has no reply yet', rows: [], want: false },
  ];

  it.each(cases)('$name', ({ rows, want }) => {
    store.session({ id: 's' });
    rows.forEach((r, i) => store.message({ session: 's', role: 'user', content: 'x', timestamp: i, ...r }));
    expect(sessionSnapshot('s').settled).toBe(want);
  });
});

describe('decodeContent', () => {
  const enc = (v: unknown) => `\u0000json:${JSON.stringify(v)}`;
  const img = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } };
  const cases = [
    { name: 'plain text is trimmed', raw: ' hi ', want: 'hi' },
    { name: 'text parts are joined', raw: enc([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), want: 'a\nb' },
    { name: 'an image is named, not dumped', raw: enc([{ type: 'text', text: 'look' }, img]), want: 'look\n[image]' },
    { name: 'images alone are counted', raw: enc([img, img]), want: '[2 images]' },
    { name: 'a JSON string is unwrapped', raw: enc('just text'), want: 'just text' },
    { name: 'invalid JSON stays raw', raw: '\u0000json:{oops', want: '\u0000json:{oops' },
  ];
  it.each(cases)('$name', ({ raw, want }) => {
    expect(decodeContent(raw)).toBe(want);
  });
});

describe('pageMessages', () => {
  const all: VisibleMessage[] = ['1', '2', '3', '4', '5'].map((uuid) => ({
    uuid, role: 'USER', content: uuid, timestamp: '',
  }));
  const ids = (p: { messages: { uuid: string }[] }) => p.messages.map((m) => m.uuid);

  const cases: Array<{ name: string; limit: number; before?: string; after?: string; want: string[]; hasMore: boolean }> = [
    { name: 'latest page', limit: 2, want: ['4', '5'], hasMore: true },
    { name: 'whole history fits', limit: 10, want: ['1', '2', '3', '4', '5'], hasMore: false },
    { name: 'before a cursor', limit: 2, before: '4', want: ['2', '3'], hasMore: true },
    { name: 'before reaches the start', limit: 5, before: '3', want: ['1', '2'], hasMore: false },
    { name: 'unknown before cursor', limit: 2, before: 'x', want: [], hasMore: false },
    { name: 'after a cursor', limit: 2, after: '2', want: ['3', '4'], hasMore: true },
    { name: 'after reaches the end', limit: 5, after: '3', want: ['4', '5'], hasMore: false },
    { name: 'unknown after cursor falls back to the latest page', limit: 2, after: 'x', want: ['4', '5'], hasMore: false },
  ];

  it.each(cases)('$name', ({ limit, before, after, want, hasMore }) => {
    const page = pageMessages(all, limit, before, after);
    expect(ids(page)).toEqual(want);
    expect(page.hasMore).toBe(hasMore);
    expect(page.oldestUuid).toBe(want[0]);
    expect(page.newestUuid).toBe(want[want.length - 1]);
  });

  it('getMessages reads the store', () => {
    store.session({ id: 's' }).message({ session: 's', role: 'user', content: 'q', timestamp: 1, uid: 'u' });
    expect(ids(getMessages('s', 10))).toEqual(['u']);
  });
});
