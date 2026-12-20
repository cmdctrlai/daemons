/**
 * Read-only access to Hermes's session store, ~/.hermes/state.db.
 *
 * Hermes writes it in WAL mode from several processes (CLI, gateway, desktop),
 * so each read opens a fresh read-only connection and sees every committed write.
 * Hermes publishes no client library for the store; the queries here mirror the
 * filters its own session pickers apply, and tolerate columns that older stores
 * lack.
 */

import * as fs from 'fs';
import type { MessageEntry } from '@cmdctrl/daemon-sdk';
import { stateDbPath } from './context';
import { DatabaseSync } from './sqlite';

/**
 * Sources `hermes sessions list` hides by default: third-party tool
 * integrations. One-shot (`hermes -z`) and kanban runs still list.
 */
const INTERNAL_SOURCES = ['tool'];

export interface SessionRow {
  id: string;
  title: string | null;
  cwd: string | null;
  gitRepoRoot: string | null;
  startedAt: number;
  messageCount: number;
  firstMessage: string | null;
  lastMessage: string | null;
  lastMessageAt: number | null;
}

export interface VisibleMessage {
  uuid: string;
  role: 'USER' | 'AGENT';
  content: string;
  timestamp: string;
}

export interface MessagePage {
  messages: MessageEntry[];
  hasMore: boolean;
  oldestUuid?: string;
  newestUuid?: string;
}

function toIso(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString();
}

function withDb<T>(fallback: T, fn: (db: DatabaseSync) => T): T {
  const file = stateDbPath();
  if (!fs.existsSync(file)) return fallback;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    // Hermes writes from several processes; wait out a briefly held lock.
    db.exec('PRAGMA busy_timeout = 5000');
    return fn(db);
  } catch (err) {
    console.error('[hermes-db]', err instanceof Error ? err.message : err);
    return fallback;
  } finally {
    db?.close();
  }
}

function columns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

/** A JSON field of a TEXT column that may hold invalid JSON. */
const jsonField = (column: string, field: string) =>
  `json_extract(CASE WHEN json_valid(${column}) THEN ${column} ELSE '{}' END, '$.${field}')`;

/** Session end reasons after which Hermes continues the conversation in a reset child. */
const RESET_END_REASONS = ['session_reset', 'session_switch', 'idle', 'daily', 'suspended', 'resume_pending_expired'];

/**
 * Rows Hermes injects as the next "user" input – process and delegation
 * notifications, model and personality switches, resumed turns. Hermes paints
 * them as event lines, not as something the person typed; CmdCtrl clients have
 * no event line.
 */
const NOTICE_KINDS = [
  'hidden', 'internal_notification', 'process_complete', 'async_delegation_complete', 'model_switch',
  'personality_switch', 'auto_continue',
];

/**
 * Message rows a person sees, as Hermes's own timeline reads them: the live
 * context plus turns compaction archived, minus model-only rows such as the
 * compaction summary.
 */
function visibleWhere(cols: Set<string>): string {
  const parts = [
    cols.has('compacted') ? '(active = 1 OR compacted = 1)' : 'active = 1',
    `role IN ('user', 'assistant')`,
    `content IS NOT NULL AND trim(content) != ''`,
  ];
  if (cols.has('display_metadata')) parts.push(`COALESCE(${jsonField('display_metadata', 'model_only')}, 0) = 0`);
  if (cols.has('display_kind')) {
    parts.push(`COALESCE(display_kind, '') NOT IN (${NOTICE_KINDS.map((k) => `'${k}'`).join(', ')})`);
  }
  if (cols.has('_compressed_summary')) parts.push(`"_compressed_summary" = 0`);
  return parts.join(' AND ');
}

const JSON_CONTENT = '\u0000json:';

/** Message text as a person reads it: multimodal content is stored as JSON parts. */
export function decodeContent(raw: string): string {
  if (!raw.startsWith(JSON_CONTENT)) return raw.trim();
  let parts: unknown;
  try {
    parts = JSON.parse(raw.slice(JSON_CONTENT.length));
  } catch {
    return raw.trim();
  }
  if (typeof parts === 'string') return parts.trim();
  if (!Array.isArray(parts)) return '';
  const text = parts
    .map((p) => (p && typeof p === 'object' && typeof p.text === 'string' ? p.text : ''))
    .filter((t) => t.trim())
    .join('\n')
    .trim();
  const images = parts.filter((p) => p && typeof p === 'object' && String(p.type).startsWith('image')).length;
  return [text, images ? `[${images === 1 ? 'image' : `${images} images`}]` : ''].filter(Boolean).join('\n');
}

/** Rows showing as one message: a compacted original and its live copy share a display_order. */
function displayGroup(cols: Set<string>): string {
  return cols.has('display_order')
    ? `CASE WHEN display_order IS NULL THEN 'id:' || id ELSE 'order:' || display_order END`
    : `id`;
}

/**
 * Rows Hermes's session pickers list: roots, plus branch and reset children
 * (the same conversation continued), but not sub-agent runs or compression
 * continuations.
 */
function listableWhere(cols: Set<string>): string {
  const needed = ['model_config', 'end_reason', 'ended_at', 'session_key'];
  if (!needed.every((c) => cols.has(c))) return 's.parent_session_id IS NULL';
  const reasons = RESET_END_REASONS.map((r) => `'${r}'`).join(', ');
  return `(s.parent_session_id IS NULL
    OR ${jsonField('s.model_config', '_branched_from')} IS NOT NULL
    OR ${jsonField('s.model_config', '_reset_from')} IS NOT NULL
    OR EXISTS (SELECT 1 FROM sessions p WHERE p.id = s.parent_session_id AND (
      (p.end_reason = 'branched' AND s.started_at >= p.ended_at)
      OR (p.end_reason IN (${reasons}) AND COALESCE(s.session_key, '') != '' AND s.session_key = p.session_key))))`;
}

/**
 * Sessions a person started or continued, newest first, from non-tool
 * sources, neither archived nor hidden, with at least one visible message.
 */
export function listSessions(): SessionRow[] {
  return withDb<SessionRow[]>([], (db) => {
    const cols = columns(db, 'sessions');
    const messageCols = columns(db, 'messages');
    const visible = visibleWhere(messageCols);
    const where = [
      listableWhere(cols),
      `s.source NOT IN (${INTERNAL_SOURCES.map(() => '?').join(', ')})`,
    ];
    if (cols.has('archived')) where.push('s.archived = 0');
    if (cols.has('hidden')) where.push('s.hidden = 0');
    const pick = (field: string, order: string) =>
      `(SELECT ${field} FROM messages WHERE session_id = s.id AND ${visible} ORDER BY id ${order} LIMIT 1)`;
    const rows = db
      .prepare(
        `SELECT * FROM (
           SELECT s.id, s.title, s.cwd, s.git_repo_root, s.started_at,
             (SELECT COUNT(DISTINCT ${displayGroup(messageCols)}) FROM messages
               WHERE session_id = s.id AND ${visible}) AS message_count,
             ${pick('content', 'ASC')} AS first_message,
             ${pick('content', 'DESC')} AS last_message,
             ${pick('timestamp', 'DESC')} AS last_message_at
           FROM sessions s WHERE ${where.join(' AND ')}
         ) WHERE message_count > 0
         ORDER BY COALESCE(last_message_at, started_at) DESC`,
      )
      .all(...INTERNAL_SOURCES) as Array<{
        id: string; title: string | null; cwd: string | null; git_repo_root: string | null;
        started_at: number; message_count: number; first_message: string | null;
        last_message: string | null; last_message_at: number | null;
      }>;
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      cwd: r.cwd,
      gitRepoRoot: r.git_repo_root,
      startedAt: r.started_at,
      messageCount: r.message_count,
      firstMessage: r.first_message === null ? null : decodeContent(r.first_message),
      lastMessage: r.last_message === null ? null : decodeContent(r.last_message),
      lastMessageAt: r.last_message_at,
    }));
  });
}

/**
 * The conversation as a person sees it: user and assistant rows with text.
 * Tool calls, tool results, and assistant rows that only carry tool calls are
 * excluded – they surface live as progress during a turn. Compaction keeps
 * recent turns as fresh copies sharing the original's display_order; each
 * such group shows once, with the original's uuid so paging cursors survive.
 */
function readVisible(db: DatabaseSync, sessionId: string): VisibleMessage[] {
  const cols = columns(db, 'messages');
  const uuid = cols.has('message_uid') ? `COALESCE(message_uid, CAST(id AS TEXT))` : `CAST(id AS TEXT)`;
  const group = displayGroup(cols);
  const rows = db
    .prepare(
      `SELECT uuid, role, content, timestamp FROM (
         SELECT FIRST_VALUE(${uuid}) OVER (PARTITION BY ${group} ORDER BY id) AS uuid,
           role, content, timestamp,
           MIN(id) OVER (PARTITION BY ${group}) AS sort_id,
           ROW_NUMBER() OVER (PARTITION BY ${group} ORDER BY active DESC, id DESC) AS preference
         FROM messages WHERE session_id = ? AND ${visibleWhere(cols)}
       ) WHERE preference = 1
       ORDER BY sort_id ASC`,
    )
    .all(sessionId) as Array<{ uuid: string; role: string; content: string; timestamp: number }>;
  return rows.map((r) => ({
    uuid: r.uuid,
    role: r.role === 'user' ? 'USER' : 'AGENT',
    content: decodeContent(r.content),
    timestamp: toIso(r.timestamp),
  }));
}

export function visibleMessages(sessionId: string): VisibleMessage[] {
  return withDb<VisibleMessage[]>([], (db) => readVisible(db, sessionId));
}

/**
 * Whether the session's newest live row ends a turn: an assistant reply with
 * no tool calls. Hermes saves a reply's text with its tool calls before the
 * tools run, so visible text alone does not mean the turn is over.
 */
function readSettled(db: DatabaseSync, sessionId: string): boolean {
  const cols = columns(db, 'messages');
  const where = ['session_id = ?'];
  if (cols.has('active')) where.push('active = 1');
  if (cols.has('display_metadata')) where.push(`COALESCE(${jsonField('display_metadata', 'model_only')}, 0) = 0`);
  if (cols.has('_compressed_summary')) where.push(`"_compressed_summary" = 0`);
  const toolCalls = cols.has('tool_calls') ? 'tool_calls' : 'NULL';
  const row = db
    .prepare(`SELECT role, ${toolCalls} AS tool_calls FROM messages WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 1`)
    .get(sessionId) as { role: string; tool_calls: string | null } | undefined;
  return row?.role === 'assistant' && ['', '[]', 'null'].includes((row.tool_calls ?? '').trim());
}

export interface SessionSnapshot {
  messages: VisibleMessage[];
  settled: boolean;
}

/** A session's visible messages and whether its turn is over, read from one snapshot. */
export function sessionSnapshot(sessionId: string): SessionSnapshot {
  return withDb<SessionSnapshot>({ messages: [], settled: true }, (db) => {
    db.exec('BEGIN');
    try {
      return { messages: readVisible(db, sessionId), settled: readSettled(db, sessionId) };
    } finally {
      db.exec('COMMIT');
    }
  });
}

/** One page of history in CmdCtrl's cursor shape. */
export function pageMessages(
  all: VisibleMessage[],
  limit: number,
  beforeUuid?: string,
  afterUuid?: string,
): MessagePage {
  let start: number;
  let end: number;
  if (afterUuid) {
    const idx = all.findIndex((m) => m.uuid === afterUuid);
    start = idx >= 0 ? idx + 1 : Math.max(0, all.length - limit);
    end = Math.min(start + limit, all.length);
  } else if (beforeUuid) {
    end = all.findIndex((m) => m.uuid === beforeUuid);
    if (end < 0) return { messages: [], hasMore: false };
    start = Math.max(0, end - limit);
  } else {
    end = all.length;
    start = Math.max(0, end - limit);
  }
  const messages = all.slice(start, end);
  return {
    messages,
    hasMore: afterUuid ? end < all.length : start > 0,
    oldestUuid: messages[0]?.uuid,
    newestUuid: messages[messages.length - 1]?.uuid,
  };
}

export function getMessages(
  sessionId: string,
  limit: number,
  beforeUuid?: string,
  afterUuid?: string,
): MessagePage {
  return pageMessages(visibleMessages(sessionId), limit, beforeUuid, afterUuid);
}
