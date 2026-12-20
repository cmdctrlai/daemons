import { discoverSessions } from './session-discovery';
import { TestStore } from './test-store';

// `hermes -z` and `hermes chat -q` without a TTY record source='oneshot'.
// `hermes sessions list` shows them (sessions_cmd.py excludes only 'tool'),
// so they are CLI-started sessions discovery should report.
describe('discoverSessions with CLI one-shot sessions', () => {
  it('reports a oneshot-source session', () => {
    const store = new TestStore();
    process.env.HERMES_HOME = store.home;
    try {
      store.session({ id: 'z1', source: 'oneshot', cwd: '/w/app' })
        .message({ session: 'z1', role: 'user', content: 'summarise the diff', timestamp: 1 })
        .message({ session: 'z1', role: 'assistant', content: 'done', timestamp: 2 });
      expect(discoverSessions().map((s) => s.session_id)).toContain('z1');
    } finally {
      store.close();
      delete process.env.HERMES_HOME;
    }
  });
});
