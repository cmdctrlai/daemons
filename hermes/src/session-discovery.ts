import * as path from 'path';
import type { SessionInfo } from '@cmdctrl/daemon-sdk';
import { stateDbPath } from './context';
import { listSessions, type SessionRow } from './hermes-db';

const TITLE_MAX_LEN = 50;
const PREVIEW_MAX_LEN = 100;

function firstLine(text: string | null): string {
  return (text || '').split('\n')[0].trim();
}

/** Hermes's own title, else the opening line cut at a word boundary. */
export function titleFor(row: SessionRow): string {
  if (row.title) return row.title;
  const first = firstLine(row.firstMessage);
  if (!first) return row.id;
  if (first.length <= TITLE_MAX_LEN) return first;
  const cut = first.slice(0, TITLE_MAX_LEN);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 30 ? cut.slice(0, lastSpace) : cut) + '...';
}

export function toSessionInfo(row: SessionRow): SessionInfo {
  const project = row.cwd || row.gitRepoRoot || '';
  return {
    session_id: row.id,
    slug: row.id,
    title: titleFor(row),
    project,
    project_name: project ? path.basename(project) : 'hermes',
    // Every session lives in the one store; watch_session echoes this back.
    file_path: stateDbPath(),
    last_message: firstLine(row.lastMessage).slice(0, PREVIEW_MAX_LEN),
    last_activity: new Date((row.lastMessageAt ?? row.startedAt) * 1000).toISOString(),
    is_active: false,
    message_count: row.messageCount,
  };
}

/** Every Hermes session a person started – from the CLI, a chat platform, or CmdCtrl. */
export function discoverSessions(): SessionInfo[] {
  return listSessions().map(toSessionInfo);
}
