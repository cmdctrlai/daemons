/**
 * Wires DaemonClient task handlers to the Perplexity runner and the local
 * transcript store. Kept apart from `commands/start.ts` so tests can drive it
 * with a stand-in client.
 */

import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join, resolve } from 'path';
import type { DaemonClient, ResumeHandle, TaskHandle } from '@cmdctrl/daemon-sdk';
import { History } from './history';
import { PerplexityRunner, SHUTTING_DOWN, TurnSink, sessionUrl, unconfirmedStop } from './runner';

type Client = Pick<DaemonClient, 'onTaskStart' | 'onTaskResume' | 'onTaskCancel' | 'onSessionStop' | 'onGetMessages' | 'sendEvent'>;

/** A project path as an absolute folder, with a leading `~` expanded. */
export function expandPath(projectPath: string): string {
  return resolve(projectPath.replace(/^~(?=$|\/)/, homedir()));
}

/** Why a folder can't host a new Perplexity session on this device, or null if it can. */
export function folderProblem(projectPath: string): string | null {
  const dir = expandPath(projectPath);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return `Project folder not found on this device: ${projectPath}`;
  if (dir === resolve(homedir()) || dir === '/') {
    return 'Perplexity won\'t start in a home or root folder. Choose a project folder instead.';
  }
  return null;
}

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

/** Writes base64 data-URL images to a temp folder for `--attach`. */
export function writeImages(images: string[] | undefined): { files: string[]; cleanup: () => void } {
  if (!images?.length) return { files: [], cleanup: () => {} };
  const dir = mkdtempSync(join(tmpdir(), 'cmdctrl-perplexity-'));
  const files: string[] = [];
  images.forEach((url, i) => {
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
    if (!m) return;
    const file = join(dir, `image-${i + 1}.${EXT[m[1]] ?? 'bin'}`);
    writeFileSync(file, Buffer.from(m[2], 'base64'), { mode: 0o600 });
    files.push(file);
  });
  return { files, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

type Handle = TaskHandle | ResumeHandle;

/**
 * One turn at a time per Perplexity session. A reply sent while a turn runs
 * waits for it, and the turn it waits on doesn't end its task: the server
 * knows both by one task ID, and ending it would tell every app the session
 * is idle while the reply runs. The last turn ends the run. A stop drops the
 * replies still waiting, neither sent nor recorded.
 */
class SessionQueue {
  private tails = new Map<string, Promise<unknown>>();
  private generation = new Map<string, number>();
  private waiting = new Map<string, number>();
  /** Tasks whose end a waiting reply took over, ended with the run. */
  private superseded = new Map<string, Handle[]>();
  /** An error a waiting reply held back; the run ends with it unless a later turn runs. */
  private held = new Map<string, string>();

  /** Records a turn already running on a session, so later replies wait for it. */
  track(sessionId: string, turn: Promise<unknown>): void {
    this.chain(sessionId, (this.tails.get(sessionId) ?? Promise.resolve()).then(() => turn, () => turn));
  }

  /** Runs `turn` once every earlier turn on the session has ended; `dropped` if a stop came first. */
  enqueue(sessionId: string, turn: () => Promise<unknown>, dropped: () => void): Promise<void> {
    const gen = this.generation.get(sessionId) ?? 0;
    this.waiting.set(sessionId, (this.waiting.get(sessionId) ?? 0) + 1);
    const run = (this.tails.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(() => {
      this.waiting.set(sessionId, (this.waiting.get(sessionId) ?? 1) - 1);
      if ((this.generation.get(sessionId) ?? 0) !== gen) return dropped();
      this.held.delete(sessionId);
      return turn();
    });
    this.chain(sessionId, run);
    return run.then(() => {});
  }

  /** Drops every reply still waiting on the session. */
  drop(sessionId: string): void {
    this.generation.set(sessionId, (this.generation.get(sessionId) ?? 0) + 1);
  }

  /**
   * End a turn's task, unless a reply is waiting to carry the run on. Returns
   * false when the end was held back. A held-back `error` ends the run instead
   * if every reply after it is dropped.
   */
  end(sessionId: string, handle: Handle, finish: (h: Handle) => void, error?: string): boolean {
    if (sessionId && (this.waiting.get(sessionId) ?? 0) > 0) {
      this.superseded.set(sessionId, [...(this.superseded.get(sessionId) ?? []), handle]);
      if (error) this.held.set(sessionId, error);
      return false;
    }
    // A first turn still known by its PENDING id is a task of its own; the rest share the last one's id.
    const seen = new Set([handle.taskId]);
    for (const h of this.superseded.get(sessionId) ?? []) {
      if (seen.has(h.taskId)) continue;
      seen.add(h.taskId);
      h.complete('');
    }
    this.superseded.delete(sessionId);
    const why = this.held.get(sessionId);
    this.held.delete(sessionId);
    if (why) handle.error(why);
    else finish(handle);
    return true;
  }

  private chain(sessionId: string, tail: Promise<unknown>): void {
    this.tails.set(sessionId, tail);
    void tail.finally(() => {
      if (this.tails.get(sessionId) !== tail) return;
      this.tails.delete(sessionId);
      this.waiting.delete(sessionId);
    });
  }
}

/**
 * A sink that records the agent's turn-ending text in the transcript, then
 * ends the task through the queue.
 */
function recordingSink(handle: Handle, history: History, queue: SessionQueue, key: string, threadId: () => string): TurnSink {
  const record = (text: string) => { if (threadId() && text) history.append(threadId(), 'AGENT', text); };
  return {
    progress: (a, t) => handle.progress(a, t),
    output: (text) => handle.output(text),
    complete: (result) => {
      record(result);
      queue.end(key, handle, (h) => h.complete(result));
    },
    waitForUser: (prompt, result, options) => {
      record(result);
      queue.end(key, handle, (h) => h.waitForUser(prompt, result, options));
    },
    error: (message, answer) => {
      if (answer) record(answer);
      // Held back behind a waiting reply, the error would otherwise never be seen.
      if (!queue.end(key, handle, (h) => h.error(message), message)) record(message);
    },
  };
}

/** A task ID is device:agent:native; after SESSION_STARTED the native part is the thread ID. */
function nativeId(taskId: string): string {
  return taskId.split(':').slice(2).join(':');
}

export function wireDaemon(client: Client, runner: PerplexityRunner, history: History): void {
  const queue = new SessionQueue();
  // A session's turns queue under its first task's ID, which is all the server
  // knows it by until Perplexity reports the thread: the server can send a reply
  // before then, as a second task_start or as a task_resume for the PENDING ID.
  const threads = new Map<string, string>(); // first task ID → thread ID once known
  const failures = new Map<string, string>(); // first task ID → why it never started a session
  const keys = new Map<string, string>(); // thread ID → first task ID

  const keyFor = (taskId: string, sessionId: string) =>
    keys.get(sessionId) ?? (threads.has(taskId) ? taskId : sessionId);
  const threadFor = (key: string) => (threads.has(key) ? threads.get(key)! : key);

  /** A reply: runs as `--resume <thread>` once every earlier turn on the session has ended. */
  const reply = (handle: Handle, key: string, message: string, projectPath: string | undefined, images: string[] | undefined) => {
    const dir = projectPath?.trim() ? expandPath(projectPath.trim()) : '';
    const cwd = dir && existsSync(dir) ? dir : tmpdir();
    const sink = recordingSink(handle, history, queue, key, () => threadFor(key));
    return queue.enqueue(key, async () => {
      const thread = threadFor(key);
      if (!thread || thread.startsWith('PENDING-')) {
        const why = failures.get(key);
        sink.error(why
          ? `${why}\n\nThis session never started in Perplexity, so the reply was not sent. Start a new session to retry.`
          : 'Perplexity never started this session, so the reply was not sent.');
        return;
      }
      // Checked before recording, so a reply the shutdown kept from Perplexity isn't shown as sent.
      if (runner.closed) {
        sink.error(SHUTTING_DOWN);
        return;
      }
      history.append(thread, 'USER', message);
      const files = writeImages(images);
      try {
        await runner.run(handle.taskId, { prompt: message, cwd, resume: thread, attachments: files.files }, sink);
      } finally {
        files.cleanup();
      }
    }, () => queue.end(key, handle, (h) => h.complete('')));
  };

  client.onTaskStart(async (task) => {
    // The server sends a reply as task_start until the session is a few seconds old,
    // under the PENDING ID or, once the thread is known, the canonical one.
    const replyTo = threads.has(task.taskId) ? task.taskId : keys.get(nativeId(task.taskId));
    if (replyTo) {
      await reply(task, replyTo, task.instruction, task.projectPath, task.images);
      return;
    }
    if (runner.closed) {
      task.error(SHUTTING_DOWN);
      return;
    }
    // With no project folder there is nothing local to work on, so the session runs in Perplexity Cloud.
    const projectPath = task.projectPath?.trim();
    const problem = projectPath ? folderProblem(projectPath) : null;
    if (problem) {
      task.error(problem);
      return;
    }
    const key = task.taskId;
    threads.set(key, '');
    // Until Perplexity reports the thread, the prompt is kept under the PENDING id, so a
    // first turn that fails before then still shows it; the thread's transcript then takes it over.
    const pending = nativeId(key);
    const early = pending.startsWith('PENDING-') && history.append(pending, 'USER', task.instruction) !== null;
    const sink = recordingSink(task, history, queue, key, () => threads.get(key) ?? '');
    const fail = sink.error;
    sink.error = (message, answer) => {
      // With no session there is no transcript to hold the message for a reply that waits.
      if (!threads.get(key)) failures.set(key, message);
      fail(message, answer);
    };
    sink.sessionStarted = (id) => {
      threads.set(key, id);
      keys.set(id, key);
      task.sessionStarted(id);
      if (!(early && history.move(pending, id))) history.append(id, 'USER', task.instruction);
    };
    const images = writeImages(task.images);
    try {
      const req = projectPath
        ? { prompt: task.instruction, cwd: expandPath(projectPath), attachments: images.files }
        : { prompt: task.instruction, cwd: tmpdir(), cloud: true, attachments: images.files };
      const turn = runner.run(task.taskId, req, sink);
      queue.track(key, turn);
      await turn;
    } finally {
      images.cleanup();
    }
  });

  client.onTaskResume(async (task) => {
    await reply(task, keyFor(task.taskId, task.sessionId), task.message, task.projectPath, task.images);
  });

  client.onSessionStop(({ taskId, sessionId }) => {
    queue.drop(keyFor(taskId, sessionId));
    const byId = sessionId ? runner.cancel(sessionId) : false;
    const byTask = runner.cancel(taskId);
    if (byId || byTask) return;
    // No CLI is following the turn here (it lost the status, or the daemon restarted),
    // but the cloud turn may still be running: ask Perplexity to stop it, then end the task.
    if (!sessionId || sessionId.startsWith('PENDING-')) {
      client.sendEvent(taskId, 'TASK_COMPLETE', { result: '' });
      return;
    }
    void runner.stopSession(sessionId).then((stopped) => {
      if (stopped) client.sendEvent(taskId, 'TASK_COMPLETE', { result: '' });
      else client.sendEvent(taskId, 'ERROR', { error: unconfirmedStop(sessionUrl(sessionId)) });
    });
  });

  client.onTaskCancel((taskId) => {
    if (!runner.cancel(taskId)) runner.cancel(nativeId(taskId));
  });

  client.onGetMessages((req) => history.page(req.sessionId, req.limit, req.beforeUuid, req.afterUuid));
}
