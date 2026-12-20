import { DatabaseSync } from './sqlite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { visibleMessages } from './hermes-db';

// A session after Hermes's default in-place compaction (compression.in_place =
// true): earlier turns are soft-archived under the same id as active=0,
// compacted=1, and a summary marker row (_compressed_summary=1) becomes the live
// head of the context. Hermes's own timeline reads `active = 1 OR compacted = 1`.
describe('session after in-place compaction', () => {
  let home: string;
  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-compact-'));
    const db = new DatabaseSync(path.join(home, 'state.db'));
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, parent_session_id TEXT,
        started_at REAL NOT NULL, cwd TEXT, git_repo_root TEXT, title TEXT,
        archived INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL,
        active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0,
        "_compressed_summary" INTEGER NOT NULL DEFAULT 0, message_uid TEXT);
      INSERT INTO sessions (id, source, started_at) VALUES ('S', 'cmdctrl', 1);
      INSERT INTO messages (session_id, role, content, timestamp, active, compacted) VALUES
        ('S', 'user', 'first question', 1, 0, 1),
        ('S', 'assistant', 'first answer', 2, 0, 1);
      INSERT INTO messages (session_id, role, content, timestamp, active, "_compressed_summary") VALUES
        ('S', 'user', '[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below.', 3, 1, 1);
      INSERT INTO messages (session_id, role, content, timestamp) VALUES
        ('S', 'user', 'second question', 4),
        ('S', 'assistant', 'second answer', 5);
    `);
    db.close();
    process.env.HERMES_HOME = home;
  });
  afterAll(() => {
    delete process.env.HERMES_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('keeps the conversation a person had and not the model-only summary', () => {
    expect(visibleMessages('S').map((m) => m.content)).toEqual([
      'first question',
      'first answer',
      'second question',
      'second answer',
    ]);
  });
});
