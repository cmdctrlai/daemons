/** A throwaway Hermes state.db for tests, with the columns the daemon reads. */

import { DatabaseSync } from './sqlite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface SessionSeed {
  id: string;
  source?: string;
  parent?: string;
  title?: string;
  cwd?: string;
  gitRepoRoot?: string;
  startedAt?: number;
  archived?: number;
  hidden?: number;
  modelConfig?: string;
  endReason?: string;
  endedAt?: number;
  sessionKey?: string;
}

export interface MessageSeed {
  session: string;
  role: string;
  content: string | null;
  timestamp: number;
  active?: number;
  uid?: string;
  compacted?: number;
  compressedSummary?: number;
  displayOrder?: number;
  displayMetadata?: string;
  toolCalls?: string;
}

export class TestStore {
  readonly home: string;
  private db: DatabaseSync;

  constructor() {
    this.home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-home-'));
    this.db = new DatabaseSync(path.join(this.home, 'state.db'));
    this.db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, parent_session_id TEXT,
        started_at REAL NOT NULL, cwd TEXT, git_repo_root TEXT, title TEXT,
        archived INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0,
        model_config TEXT, end_reason TEXT, ended_at REAL, session_key TEXT);
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL,
        content TEXT, timestamp REAL NOT NULL, active INTEGER NOT NULL DEFAULT 1, message_uid TEXT,
        compacted INTEGER NOT NULL DEFAULT 0, _compressed_summary INTEGER NOT NULL DEFAULT 0,
        display_order INTEGER, display_metadata TEXT, tool_calls TEXT);
    `);
  }

  session(s: SessionSeed): this {
    this.db
      .prepare(
        `INSERT INTO sessions (id, source, parent_session_id, started_at, cwd, git_repo_root, title, archived, hidden,
           model_config, end_reason, ended_at, session_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(s.id, s.source ?? 'cli', s.parent ?? null, s.startedAt ?? 1000, s.cwd ?? null,
        s.gitRepoRoot ?? null, s.title ?? null, s.archived ?? 0, s.hidden ?? 0,
        s.modelConfig ?? null, s.endReason ?? null, s.endedAt ?? null, s.sessionKey ?? null);
    return this;
  }

  message(m: MessageSeed): this {
    this.db
      .prepare(
        `INSERT INTO messages (session_id, role, content, timestamp, active, message_uid,
           compacted, _compressed_summary, display_order, display_metadata, tool_calls)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(m.session, m.role, m.content, m.timestamp, m.active ?? 1, m.uid ?? null,
        m.compacted ?? 0, m.compressedSummary ?? 0, m.displayOrder ?? null, m.displayMetadata ?? null, m.toolCalls ?? null);
    return this;
  }

  close(): void {
    this.db.close();
    fs.rmSync(this.home, { recursive: true, force: true });
  }
}
