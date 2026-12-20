import type { VisibleMessage } from './hermes-db';
import { SessionWatcher, type SessionActivity } from './session-watcher';

const msg = (uuid: string, role: 'USER' | 'AGENT', content = uuid): VisibleMessage => ({
  uuid, role, content, timestamp: `t-${uuid}`,
});

function harness(initial: Record<string, VisibleMessage[]>, settled = true) {
  const store = { ...initial };
  const state = { settled };
  const events: SessionActivity[] = [];
  const watcher = new SessionWatcher((a) => events.push(a), (id) => ({ messages: store[id] ?? [], settled: state.settled }));
  return { store, state, events, watcher };
}

afterEach(() => jest.useRealTimers());

describe('SessionWatcher.poll', () => {
  const cases: Array<{
    name: string;
    before: VisibleMessage[];
    after: VisibleMessage[];
    settled?: boolean;
    want: Partial<SessionActivity>[];
  }> = [
    { name: 'nothing new', before: [msg('1', 'USER')], after: [msg('1', 'USER')], want: [] },
    {
      name: 'a reply completes the turn',
      before: [msg('1', 'USER')],
      after: [msg('1', 'USER'), msg('2', 'AGENT', 'done')],
      want: [{ sessionId: 's', lastMessage: 'done', messageCount: 2, isCompletion: true, lastActivity: 't-2' }],
    },
    {
      name: 'a reply ahead of tool calls is activity, not completion',
      before: [msg('1', 'USER')],
      after: [msg('1', 'USER'), msg('2', 'AGENT', 'checking')],
      settled: false,
      want: [{ lastMessage: 'checking', isCompletion: false }],
    },
    {
      name: 'a new prompt is activity, not completion',
      before: [msg('1', 'AGENT')],
      after: [msg('1', 'AGENT'), msg('2', 'USER')],
      want: [{ messageCount: 2, isCompletion: false }],
    },
    {
      name: 'the first message in an empty session',
      before: [],
      after: [msg('1', 'USER')],
      want: [{ messageCount: 1, isCompletion: false }],
    },
    {
      name: 'a long reply is previewed',
      before: [],
      after: [msg('1', 'AGENT', 'x'.repeat(150))],
      want: [{ lastMessage: 'x'.repeat(100) }],
    },
  ];

  it.each(cases)('$name', ({ before, after, settled, want }) => {
    const { store, events, watcher } = harness({ s: before }, settled);
    watcher.watchSession('s');
    store.s = after;
    watcher.poll();
    watcher.shutdown();
    expect(events).toHaveLength(want.length);
    want.forEach((w, i) => expect(events[i]).toMatchObject(w));
  });

  it('reports each change once', () => {
    const { store, events, watcher } = harness({ s: [] });
    watcher.watchSession('s');
    store.s = [msg('1', 'USER')];
    watcher.poll();
    watcher.poll();
    watcher.shutdown();
    expect(events).toHaveLength(1);
  });

  it('completes a turn whose final reply has no text', () => {
    const { store, state, events, watcher } = harness({ s: [msg('1', 'USER')] }, false);
    watcher.watchSession('s');
    store.s = [msg('1', 'USER'), msg('2', 'AGENT', 'checking')];
    watcher.poll();
    state.settled = true;
    watcher.poll();
    watcher.poll();
    watcher.shutdown();
    expect(events.map((e) => [e.lastMessage, e.isCompletion])).toEqual([['checking', false], ['checking', true]]);
  });

  it('completes a turn that ended while the session was unwatched', () => {
    const { store, state, events, watcher } = harness({ s: [msg('1', 'USER')] }, false);
    watcher.watchSession('s');
    store.s = [msg('1', 'USER'), msg('2', 'AGENT', 'checking')];
    watcher.poll();
    watcher.unwatchSession('s');
    store.s = [...store.s, msg('3', 'AGENT', 'done')];
    state.settled = true;
    watcher.watchSession('s');
    watcher.poll();
    watcher.shutdown();
    expect(events.map((e) => [e.lastMessage, e.isCompletion])).toEqual([['checking', false], ['done', true]]);
  });

  it('reports nothing when watching a session already at rest', () => {
    const { events, watcher } = harness({ s: [msg('1', 'USER'), msg('2', 'AGENT')] });
    watcher.watchSession('s');
    watcher.poll();
    watcher.shutdown();
    expect(events).toEqual([]);
  });

  it('stops reporting an unwatched session', () => {
    const { store, events, watcher } = harness({ s: [] });
    watcher.watchSession('s');
    watcher.unwatchSession('s');
    store.s = [msg('1', 'USER')];
    watcher.poll();
    expect(events).toEqual([]);
  });

  it('polls on a timer while anything is watched', () => {
    jest.useFakeTimers();
    const { store, events, watcher } = harness({ a: [], b: [] });
    watcher.watchSession('a');
    watcher.watchSession('b');
    store.a = [msg('1', 'AGENT')];
    store.b = [msg('2', 'AGENT')];
    jest.advanceTimersByTime(1000);
    expect(events.map((e) => e.sessionId).sort()).toEqual(['a', 'b']);
    watcher.unwatchSession('a');
    watcher.unwatchSession('b');
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('SessionWatcher turns the daemon runs', () => {
  const summary = (events: SessionActivity[]) => events.map((e) => [e.sessionId, e.lastMessage, e.isCompletion]);
  beforeEach(() => jest.useFakeTimers());

  it('announces the completion with no server watch', () => {
    const { store, events, watcher } = harness({});
    watcher.beginTurn('s');
    store.s = [msg('1', 'USER'), msg('2', 'AGENT', 'done')];
    watcher.endTurn('s', true);
    expect(summary(events)).toEqual([['s', 'done', true]]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('announces the completion once when the poll already saw it', () => {
    const { store, events, watcher } = harness({});
    watcher.beginTurn('s');
    store.s = [msg('1', 'USER'), msg('2', 'AGENT', 'done')];
    watcher.poll();
    watcher.endTurn('s', true);
    watcher.poll();
    watcher.shutdown();
    expect(summary(events)).toEqual([['s', 'done', true]]);
  });

  it('announces the completion when the reply was written before the turn was seen', () => {
    const { events, watcher } = harness({ s: [msg('1', 'USER'), msg('2', 'AGENT', 'done')] });
    watcher.beginTurn('s');
    watcher.endTurn('s', true);
    expect(summary(events)).toEqual([['s', 'done', true]]);
  });

  it('announces a resumed turn, not the reply before it', () => {
    const { store, events, watcher } = harness({ s: [msg('1', 'USER'), msg('2', 'AGENT', 'old')] });
    watcher.beginTurn('s');
    watcher.poll();
    store.s = [...store.s, msg('3', 'USER', 'again'), msg('4', 'AGENT', 'new')];
    watcher.endTurn('s', true);
    expect(summary(events)).toEqual([['s', 'new', true]]);
  });

  it('keeps watching through a server unwatch mid-turn', () => {
    const { store, events, watcher } = harness({});
    watcher.watchSession('s');
    watcher.beginTurn('s');
    watcher.unwatchSession('s');
    store.s = [msg('1', 'USER'), msg('2', 'AGENT', 'done')];
    watcher.endTurn('s', true);
    expect(summary(events)).toEqual([['s', 'done', true]]);
  });

  it('a server watch during or after the turn does not announce it again', () => {
    const { store, events, watcher } = harness({});
    watcher.beginTurn('s');
    store.s = [msg('1', 'USER'), msg('2', 'AGENT', 'done')];
    watcher.watchSession('s');
    watcher.endTurn('s', true);
    watcher.poll();
    watcher.unwatchSession('s');
    watcher.watchSession('s');
    watcher.poll();
    watcher.shutdown();
    expect(summary(events)).toEqual([['s', 'done', true]]);
  });

  it('a server watch outlives the turn', () => {
    const { store, events, watcher } = harness({});
    watcher.watchSession('s');
    watcher.beginTurn('s');
    store.s = [msg('1', 'USER'), msg('2', 'AGENT', 'done')];
    watcher.endTurn('s', true);
    store.s = [...store.s, msg('3', 'USER', 'from the cli')];
    watcher.poll();
    watcher.shutdown();
    expect(summary(events)).toEqual([['s', 'done', true], ['s', 'from the cli', false]]);
  });

  it('a cancelled turn is not announced complete', () => {
    const { store, events, watcher } = harness({});
    watcher.beginTurn('s');
    store.s = [msg('1', 'USER')];
    watcher.endTurn('s', false);
    expect(summary(events)).toEqual([['s', '1', false]]);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('SessionWatcher completion body', () => {
  it('does not announce the user\'s own prompt as the reply of a turn that wrote none', () => {
    const { store, events, watcher } = harness({ s: [msg('1', 'USER'), msg('2', 'AGENT', 'old')] });
    watcher.beginTurn('s');
    store.s = [...store.s, msg('3', 'USER', 'my prompt')];
    watcher.endTurn('s', true);
    expect(events.filter((e) => e.isCompletion && e.lastMessage === 'my prompt')).toEqual([]);
  });
});
