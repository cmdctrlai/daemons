/**
 * Transcript store. Perplexity keeps sessions in its cloud and the CLI writes
 * no local transcript, so the daemon records each turn it runs, one JSONL file
 * per session, so history survives a daemon restart.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import type { MessageEntry } from '@cmdctrl/daemon-sdk';

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

export interface MessagePage {
  messages: MessageEntry[];
  hasMore: boolean;
  oldestUuid?: string;
  newestUuid?: string;
}

export class History {
  constructor(private readonly dir: string) {}

  private file(sessionId: string): string | null {
    return SAFE_ID.test(sessionId) ? join(this.dir, `${sessionId}.jsonl`) : null;
  }

  append(sessionId: string, role: MessageEntry['role'], content: string): MessageEntry | null {
    const file = this.file(sessionId);
    if (!file) return null;
    const entry: MessageEntry = { uuid: randomUUID(), role, content, timestamp: new Date().toISOString() };
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    return entry;
  }

  /** Moves a transcript to another session ID. False if there is none, or the target has one. */
  move(from: string, to: string): boolean {
    const src = this.file(from);
    const dst = this.file(to);
    if (!src || !dst || !existsSync(src) || existsSync(dst)) return false;
    renameSync(src, dst);
    return true;
  }

  read(sessionId: string): MessageEntry[] {
    const file = this.file(sessionId);
    if (!file || !existsSync(file)) return [];
    const out: MessageEntry[] = [];
    for (const line of readFileSync(file, 'utf-8').split('\n')) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch { /* a torn last line from a crash mid-write */ }
    }
    return out;
  }

  page(sessionId: string, limit: number, beforeUuid?: string, afterUuid?: string): MessagePage {
    let messages = this.read(sessionId);
    if (beforeUuid) {
      const idx = messages.findIndex((m) => m.uuid === beforeUuid);
      if (idx >= 0) messages = messages.slice(0, idx);
    }
    if (afterUuid) {
      const idx = messages.findIndex((m) => m.uuid === afterUuid);
      if (idx >= 0) messages = messages.slice(idx + 1);
    }
    const limited = limit > 0 ? messages.slice(-limit) : messages;
    return {
      messages: limited,
      hasMore: messages.length > limited.length,
      oldestUuid: limited[0]?.uuid,
      newestUuid: limited[limited.length - 1]?.uuid,
    };
  }
}
