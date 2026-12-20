import { DatabaseSync } from './sqlite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { visibleMessages } from './hermes-db';

// When a background process finishes, the Hermes CLI queues the rendered
// notification as the next "user" input and persists it with
// display_kind='process_complete' (cli_process_notifications.py,
// TimelineNotification: "the compact human title the surface paints instead of
// the raw notification wall"). Diagnostics use 'internal_notification'. Hermes
// paints display_metadata.display_text as an event line, never the raw wall as
// something the person typed.
describe('process notifications Hermes paints as events', () => {
  let home: string;
  const WALL = '[IMPORTANT: Background process proc_1 completed (exit 0)]\nnpm WARN deprecated 4000 lines of raw output';
  const DIAG = '[Background process proc_2 diagnostic] watchdog restarted';
  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-notice-'));
    const db = new DatabaseSync(path.join(home, 'state.db'));
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, parent_session_id TEXT,
        started_at REAL NOT NULL, cwd TEXT, git_repo_root TEXT, title TEXT,
        archived INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL,
        active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0,
        "_compressed_summary" INTEGER NOT NULL DEFAULT 0, message_uid TEXT,
        display_kind TEXT, display_metadata TEXT);
      INSERT INTO sessions (id, source, started_at) VALUES ('S', 'cli', 1);
    `);
    const ins = db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, display_kind, display_metadata) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    ins.run('S', 'user', 'run npm install in the background', 1, null, null);
    ins.run('S', 'assistant', 'Started it.', 2, null, null);
    ins.run('S', 'user', WALL, 3, 'process_complete',
      '{"display_text":"Background process finished: npm install","notification_category":"result"}');
    ins.run('S', 'assistant', 'Install finished.', 4, null, null);
    ins.run('S', 'user', DIAG, 5, 'internal_notification', '{"notification_category":"diagnostic"}');
    ins.run('S', 'assistant', 'Noted.', 6, null, null);
    db.close();
    process.env.HERMES_HOME = home;
  });
  afterAll(() => {
    delete process.env.HERMES_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('does not show a notification as a message the person sent', () => {
    const userTexts = visibleMessages('S').filter((m) => m.role === 'USER').map((m) => m.content);
    expect(userTexts).toEqual(['run npm install in the background']);
  });
});
