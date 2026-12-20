import { TestStore } from './test-store';
import { SessionWatcher, type SessionActivity } from './session-watcher';

// Hermes saves a reply's text before its tools run; the server pushes a
// notification on every completion, so mid-turn text must not report one.
describe('SessionWatcher mid-turn', () => {
  let store: TestStore;
  const prevHome = process.env.HERMES_HOME;

  beforeEach(() => {
    store = new TestStore().session({ id: 'S' });
    process.env.HERMES_HOME = store.home;
  });
  afterEach(() => {
    store.close();
    if (prevHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prevHome;
  });

  it('does not report a tool-call preamble as the turn completing', () => {
    const events: SessionActivity[] = [];
    const watcher = new SessionWatcher((a) => events.push(a));
    store.message({ session: 'S', role: 'user', content: 'earlier', timestamp: 1 });
    store.message({ session: 'S', role: 'assistant', content: 'earlier reply', timestamp: 2 });
    watcher.watchSession('S');

    // Mid-turn state as Hermes flushes it: prompt, preamble+tool_calls, tool result.
    store.message({ session: 'S', role: 'user', content: 'list the files', timestamp: 3 });
    store.message({ session: 'S', role: 'assistant', content: "I'll list the files first.", timestamp: 4 });
    store.message({ session: 'S', role: 'tool', content: 'a.txt\nb.txt', timestamp: 5 });
    watcher.poll();
    watcher.shutdown();

    expect(events).toHaveLength(1);
    expect(events[0].isCompletion).toBe(false);
  });
});
