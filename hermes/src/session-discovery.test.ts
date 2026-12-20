import * as path from 'path';
import type { SessionRow } from './hermes-db';
import { discoverSessions, titleFor, toSessionInfo } from './session-discovery';
import { TestStore } from './test-store';

const row = (over: Partial<SessionRow> = {}): SessionRow => ({
  id: 'sid', title: null, cwd: null, gitRepoRoot: null, startedAt: 100,
  messageCount: 1, firstMessage: null, lastMessage: null, lastMessageAt: null, ...over,
});

describe('titleFor', () => {
  const long = 'Refactor the session watcher so that it polls the store instead of the file';
  const cases = [
    { name: 'Hermes title wins', row: row({ title: 'Named', firstMessage: 'hi' }), want: 'Named' },
    { name: 'short first line', row: row({ firstMessage: 'fix the build\nmore' }), want: 'fix the build' },
    { name: 'long first line cut at a word', row: row({ firstMessage: long }), want: 'Refactor the session watcher so that it polls the...' },
    { name: 'long unbroken first line cut hard', row: row({ firstMessage: 'x'.repeat(60) }), want: 'x'.repeat(50) + '...' },
    { name: 'no message falls back to the id', row: row(), want: 'sid' },
  ];
  it.each(cases)('$name', ({ row: r, want }) => {
    expect(titleFor(r)).toBe(want);
  });
});

describe('toSessionInfo', () => {
  const cases = [
    { name: 'project from cwd', row: row({ cwd: '/w/app', gitRepoRoot: '/w' }), project: '/w/app', projectName: 'app' },
    { name: 'project from git root', row: row({ gitRepoRoot: '/w/repo' }), project: '/w/repo', projectName: 'repo' },
    { name: 'no project', row: row(), project: '', projectName: 'hermes' },
  ];
  it.each(cases)('$name', ({ row: r, project, projectName }) => {
    const info = toSessionInfo(r);
    expect(info.project).toBe(project);
    expect(info.project_name).toBe(projectName);
  });

  it('maps activity, preview and the shared store path', () => {
    process.env.HERMES_HOME = '/h';
    const info = toSessionInfo(row({ lastMessage: `line one\nline two`, lastMessageAt: 200, messageCount: 4 }));
    delete process.env.HERMES_HOME;
    expect(info).toMatchObject({
      session_id: 'sid',
      file_path: path.join('/h', 'state.db'),
      last_message: 'line one',
      last_activity: new Date(200_000).toISOString(),
      message_count: 4,
      is_active: false,
    });
  });

  it('falls back to the start time when there is no message time', () => {
    expect(toSessionInfo(row()).last_activity).toBe(new Date(100_000).toISOString());
  });
});

describe('discoverSessions', () => {
  it('reports the store sessions', () => {
    const store = new TestStore();
    process.env.HERMES_HOME = store.home;
    try {
      store.session({ id: 'a', source: 'cmdctrl' }).message({ session: 'a', role: 'user', content: 'hi', timestamp: 1 });
      expect(discoverSessions().map((s) => s.session_id)).toEqual(['a']);
    } finally {
      store.close();
      delete process.env.HERMES_HOME;
    }
  });
});
