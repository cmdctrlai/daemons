import { DatabaseSync } from './sqlite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { visibleMessages } from './hermes-db';

// Rows Hermes writes but never paints as a conversation turn:
//  - a background-process / delegation notification the CLI queues as the next
//    "user" input (cli_chat_turn_mixin.py: content=str(message), display_kind set)
//  - multimodal content, stored as "\x00json:" + JSON (hermes_state_messages._encode_content)
describe('rows Hermes keeps out of its transcript', () => {
  let home: string;
  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-display-'));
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
    ins.run('S', 'user', 'run the build in the background', 1, null, null);
    ins.run('S', 'assistant', 'Started it.', 2, null, null);
    ins.run('S', 'user', '[IMPORTANT: Background process proc_1 heartbeat] 4000 lines of raw output ...', 3, 'hidden',
      '{"display_text":"Background Process Output after 5m: make","notification_category":"result"}');
    ins.run('S', 'assistant', 'Still building.', 4, null, null);
    ins.run('S', 'user', '\u0000json:[{"type":"text","text":"what is in this picture?"},{"type":"image_url","image_url":{"url":"data:image/png;base64,iVBORw0KGgo"}}]', 5, null, null);
    db.close();
    process.env.HERMES_HOME = home;
  });
  afterAll(() => {
    delete process.env.HERMES_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('does not show a hidden notification row as a user message', () => {
    const contents = visibleMessages('S').map((m) => m.content);
    expect(contents.some((c) => c.includes('heartbeat'))).toBe(false);
  });

  it('does not show the raw \\x00json: encoding of multimodal content', () => {
    const contents = visibleMessages('S').map((m) => m.content);
    expect(contents.some((c) => c.includes('json:[') || c.includes('base64'))).toBe(false);
  });
});
