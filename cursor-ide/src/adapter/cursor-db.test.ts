import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from './sqlite';

// The Cursor paths come from os.homedir(), so point HOME at a scratch dir before loading them.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-home-'));
process.env.HOME = home;
const dbFile = path.join(home, 'Library/Application Support/Cursor/User/globalStorage/state.vscdb');
fs.mkdirSync(path.dirname(dbFile), { recursive: true });

const seed = new DatabaseSync(dbFile);
seed.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
const put = seed.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)');
const composer = (id: string, lastUpdatedAt: number) =>
  JSON.stringify({ composerId: id, name: id, createdAt: 1, lastUpdatedAt });
const bubble = (id: string, type: number, text: string, createdAt: string) =>
  JSON.stringify({ _v: 1, type, bubbleId: id, text, createdAt });
put.run('composerData:as-text', composer('as-text', 2));
put.run('composerData:as-blob', Buffer.from(composer('as-blob', 3)));
put.run('bubbleId:as-blob:b1', Buffer.from(bubble('b1', 1, 'hello', '2026-01-01T00:00:00Z')));
put.run('bubbleId:as-blob:b2', bubble('b2', 2, 'hi there', '2026-01-01T00:00:01Z'));
seed.close();

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { CursorDB } = require('./cursor-db') as typeof import('./cursor-db');

test('reads composers stored as TEXT and as BLOB', () => {
  const db = new CursorDB();
  assert.deepEqual(
    db.getComposers().map((c) => c.composerId),
    ['as-blob', 'as-text'],
  );
  db.close();
});

test('reads bubbles of either storage class', () => {
  const cases: Array<{ name: string; run: (db: InstanceType<typeof CursorDB>) => unknown; want: unknown }> = [
    {
      name: 'composer data from BLOB',
      run: (db) => (db.getComposerData('as-blob') as unknown as { composerId?: string } | null)?.composerId,
      want: 'as-blob',
    },
    { name: 'bubbles in time order', run: (db) => db.getBubbles('as-blob').map((b) => b.text), want: ['hello', 'hi there'] },
    { name: 'latest bubble', run: (db) => db.getLatestBubble('as-blob')?.bubbleId, want: 'b2' },
    { name: 'bubble count', run: (db) => db.getBubbleCount('as-blob'), want: 2 },
    {
      name: 'messages',
      run: (db) => db.getMessages('as-blob', 10).messages.map((m) => `${m.role}:${m.content}`),
      want: ['USER:hello', 'AGENT:hi there'],
    },
  ];
  for (const c of cases) {
    const db = new CursorDB();
    assert.deepEqual(c.run(db), c.want, c.name);
    db.close();
  }
});

test('opens the database read-only with a busy timeout', () => {
  const db = new CursorDB();
  db.getComposers();
  const handle = (db as unknown as { globalDb: DatabaseSync }).globalDb;
  assert.throws(() => handle.exec('DELETE FROM cursorDiskKV'), /readonly/);
  assert.deepEqual({ ...handle.prepare('PRAGMA busy_timeout').get() }, { timeout: 5000 });
  db.close();
});
