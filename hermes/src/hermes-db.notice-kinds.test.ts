import { DatabaseSync } from './sqlite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { listSessions, visibleMessages } from './hermes-db';

// Each kind Hermes paints as an event line (cli_agent_setup_mixin.py
// _RESUME_EVENT_KEYS, plus the gateway's internal_notification) must never be
// a user message, the session's title source, or its preview.
describe.each([
  'process_complete', 'async_delegation_complete', 'model_switch', 'auto_continue', 'internal_notification',
])('a %s row', (kind) => {
  let home: string;
  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-kinds-'));
    const db = new DatabaseSync(path.join(home, 'state.db'));
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, parent_session_id TEXT,
        started_at REAL NOT NULL, cwd TEXT, git_repo_root TEXT, title TEXT,
        archived INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL,
        active INTEGER NOT NULL DEFAULT 1, display_kind TEXT, display_metadata TEXT);
      INSERT INTO sessions (id, source, started_at) VALUES ('S', 'cli', 1);
    `);
    const ins = db.prepare(`INSERT INTO messages (session_id, role, content, timestamp, display_kind) VALUES (?, ?, ?, ?, ?)`);
    ins.run('S', 'user', 'NOTICE first', 1, kind);
    ins.run('S', 'user', 'hello', 2, null);
    ins.run('S', 'assistant', 'hi', 3, null);
    ins.run('S', 'user', 'NOTICE last', 4, kind);
    db.close();
    process.env.HERMES_HOME = home;
  });
  afterAll(() => {
    delete process.env.HERMES_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('is not a message', () => {
    expect(visibleMessages('S').map((m) => [m.role, m.content])).toEqual([['USER', 'hello'], ['AGENT', 'hi']]);
  });

  it('is neither the title source nor the preview', () => {
    expect(listSessions()).toMatchObject([{ firstMessage: 'hello', lastMessage: 'hi', messageCount: 2 }]);
  });
});
