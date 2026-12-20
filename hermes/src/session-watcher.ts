/**
 * Polls state.db for new visible messages in watched sessions. Polling rather
 * than fs.watch: every Hermes session shares the one database file, so a file
 * event says nothing about which session changed.
 */

import { NO_REPLY, stateDbPath } from './context';
import { sessionSnapshot, type SessionSnapshot, type VisibleMessage } from './hermes-db';

export interface SessionActivity {
  sessionId: string;
  filePath: string;
  lastMessage: string;
  messageCount: number;
  isCompletion: boolean;
  lastActivity: string;
}

const POLL_INTERVAL_MS = 1000;

/** The newest visible message last reported, and whether it ended the turn. */
interface Reported {
  uuid?: string;
  completed: boolean;
}

export class SessionWatcher {
  private watched = new Map<string, Reported>();
  /** Sessions the server asked to watch. */
  private serverWatched = new Set<string>();
  /** Sessions with a daemon-run turn in flight; they stay watched until it ends. */
  private turns = new Set<string>();
  /** Daemon-run turns whose completion has not been reported yet. */
  private owed = new Set<string>();
  /** Sessions last reported mid-turn, kept across an unwatch so a rewatch still reports the turn's end. */
  private midTurn = new Map<string, Reported>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private onActivity: (a: SessionActivity) => void,
    private read: (sessionId: string) => SessionSnapshot = sessionSnapshot,
  ) {}

  watchSession(sessionId: string): void {
    this.serverWatched.add(sessionId);
    this.track(sessionId);
  }

  unwatchSession(sessionId: string): void {
    this.serverWatched.delete(sessionId);
    if (!this.turns.has(sessionId)) this.untrack(sessionId);
  }

  /**
   * Watches a session for a turn the daemon runs. The server can only watch
   * once report_sessions names the session, which may be after a short turn ends.
   */
  beginTurn(sessionId: string): void {
    this.turns.add(sessionId);
    this.owed.add(sessionId);
    this.track(sessionId);
  }

  /** Reports the turn's end – as a completion if it finished – and releases its watch. */
  endTurn(sessionId: string, completed: boolean): void {
    if (!this.turns.delete(sessionId)) return;
    const seen = this.watched.get(sessionId);
    if (seen) this.pollSession(sessionId, seen);
    if (completed && this.owed.has(sessionId)) {
      // The reply landed before the turn was first read, or the turn ended
      // without a visible reply; the finished process is the authority.
      const { messages } = this.read(sessionId);
      const newest = messages.at(-1);
      if (newest) this.report(sessionId, messages, { uuid: newest.uuid, completed: true });
    }
    this.owed.delete(sessionId);
    if (!this.serverWatched.has(sessionId)) this.untrack(sessionId);
  }

  shutdown(): void {
    this.stopTimer();
    this.watched.clear();
    this.serverWatched.clear();
    this.turns.clear();
    this.owed.clear();
    this.midTurn.clear();
  }

  poll(): void {
    for (const [sessionId, seen] of this.watched) this.pollSession(sessionId, seen);
  }

  private track(sessionId: string): void {
    if (this.watched.has(sessionId)) return;
    const { messages, settled } = this.read(sessionId);
    const newest = messages.at(-1);
    this.watched.set(sessionId, this.midTurn.get(sessionId) ?? {
      uuid: newest?.uuid,
      completed: newest?.role === 'AGENT' && settled,
    });
    if (!this.timer) this.timer = setInterval(() => this.poll(), POLL_INTERVAL_MS);
  }

  private untrack(sessionId: string): void {
    this.watched.delete(sessionId);
    if (this.watched.size === 0) this.stopTimer();
  }

  /**
   * Reports a new message, or the turn ending without one: Hermes can end a
   * turn with an empty reply, so the newest visible message stays the same.
   */
  private pollSession(sessionId: string, seen: Reported): void {
    const { messages, settled } = this.read(sessionId);
    const newest = messages.at(-1);
    if (!newest) return;
    const completed = newest.role === 'AGENT' && settled;
    if (newest.uuid === seen.uuid && (seen.completed || !completed)) return;
    this.report(sessionId, messages, { uuid: newest.uuid, completed });
  }

  private report(sessionId: string, messages: VisibleMessage[], reported: Required<Reported>): void {
    const newest = messages.at(-1)!;
    // A completion announces the agent's reply; a turn that wrote none must not
    // announce the user's own prompt in its place.
    const body = reported.completed && newest.role !== 'AGENT' ? NO_REPLY : newest.content;
    if (this.watched.has(sessionId)) this.watched.set(sessionId, reported);
    if (reported.completed) {
      this.midTurn.delete(sessionId);
      this.owed.delete(sessionId);
    } else {
      this.midTurn.set(sessionId, reported);
    }
    this.onActivity({
      sessionId,
      filePath: stateDbPath(),
      lastMessage: body.slice(0, 100),
      messageCount: messages.length,
      isCompletion: reported.completed,
      lastActivity: newest.timestamp,
    });
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
