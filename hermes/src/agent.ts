/**
 * Hermes Agent integration.
 *
 * Each turn spawns `hermes chat --query-file - --format stream-json`, which
 * answers one prompt and exits, writing newline-delimited JSON to stdout:
 * `system/init` (carries the session id) → `text` deltas, `tool_use`,
 * `tool_result` → one terminal `result`. Diagnostics go to stderr. Hermes owns
 * session storage (~/.hermes/state.db), so a follow-up is the same command with
 * `--resume <id>`, and every session stays visible to `hermes sessions list`.
 */

import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as readline from 'readline';
import { NO_REPLY, hermesBin } from './context';

export type ProgressFn = (action: string, target: string) => void;

export interface TurnResult {
  sessionId: string;
  result: string;
}

/** The subset of a stream-json event the daemon reads. */
interface StreamEvent {
  type?: string;
  subtype?: string;
  session_id?: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
  exit_code?: number;
  error?: string;
}

/**
 * The prompt goes on stdin (`--query-file -`): argv caps out near 1 MB on macOS
 * and 128 KB per argument on Linux, and stdin needs no quoting. `--source cli`
 * replaces the default `oneshot` source, which Hermes hides from its session
 * pickers; as a CLI session it also records its working directory and returns
 * to it on every resume.
 */
export function buildArgs(resumeSessionId?: string): string[] {
  const args = ['chat', '--query-file', '-', '--format', 'stream-json', '--source', 'cli'];
  if (resumeSessionId) args.push('--resume', resumeSessionId);
  return args;
}

/** Folds one turn's stream-json lines into a session id, progress, and reply. */
export class TurnReader {
  sessionId?: string;
  private deltas = '';
  private final?: StreamEvent;
  private writing = false;

  constructor(
    private onProgress: ProgressFn,
    private onSessionId?: (id: string) => void,
  ) {}

  line(raw: string): void {
    if (!raw.trim()) return;
    let ev: StreamEvent;
    try {
      ev = JSON.parse(raw);
    } catch {
      return; // stdout is protocol-only, but a stray print must not kill the turn
    }
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init') {
          this.learnSessionId(ev.session_id);
          this.onProgress('Thinking', '');
        }
        break;
      case 'text':
        if (typeof ev.text === 'string') this.deltas += ev.text;
        if (!this.writing) {
          this.writing = true;
          this.onProgress('Writing', '');
        }
        break;
      case 'tool_use': {
        this.writing = false;
        const name = String(ev.name || 'tool');
        this.onProgress(verbForTool(name), describeToolTarget(ev.input));
        break;
      }
      case 'result':
        this.learnSessionId(ev.session_id);
        this.final = ev;
        break;
    }
  }

  /**
   * The turn's outcome once the process has exited. Throws with the most
   * specific reason available: Hermes's own stderr explanation beats the
   * generic `error` field in the result record.
   */
  finish(exitCode: number, stderr: string): TurnResult {
    const sessionId = this.sessionId || sessionIdFromStderr(stderr);
    const failed = exitCode !== 0 || !this.final || (this.final.exit_code ?? 0) !== 0;
    if (failed) {
      const reason = stderrReason(stderr) || this.final?.error || `hermes exited with code ${exitCode}`;
      throw new Error(reason);
    }
    if (!sessionId) throw new Error('hermes did not report a session id');
    const text = (this.final?.text || this.deltas).trim();
    return { sessionId, result: text || NO_REPLY };
  }

  private learnSessionId(id: string | undefined): void {
    if (!id || this.sessionId) return;
    this.sessionId = id;
    this.onSessionId?.(id);
  }
}

const SESSION_ID_LINE = /^session_id:\s*(\S+)/m;
/** Hermes's dependency-install progress, printed before a turn when its runtime needs syncing. */
const PROGRESS_LINE = /^(?:[→✓]\s|Preparing the isolated Hermes runtime|hermes: preparing dependencies\b)/;
const ANSI = /\x1b\[[0-9;]*m/g;

export function sessionIdFromStderr(stderr: string): string | undefined {
  return stderr.match(SESSION_ID_LINE)?.[1];
}

/** The last few meaningful stderr lines, without colour codes, install progress or the session-id trailer. */
export function stderrReason(stderr: string): string {
  return stderr
    .replace(ANSI, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !SESSION_ID_LINE.test(l) && !PROGRESS_LINE.test(l))
    .slice(-5)
    .join('\n');
}

export function verbForTool(name: string): string {
  if (name === 'terminal' || name === 'execute_code' || name === 'process_manage') return 'Running';
  if (name === 'read_file') return 'Reading';
  if (name === 'write_file') return 'Writing';
  if (name === 'patch') return 'Editing';
  if (name === 'search_files' || name === 'session_search') return 'Searching';
  if (name.startsWith('web_') || name.startsWith('browser_')) return 'Browsing';
  if (name === 'delegate_task') return 'Delegating';
  return 'Using';
}

const TARGET_KEYS = ['command', 'code', 'path', 'file_path', 'pattern', 'query', 'url', 'goal'];

export function describeToolTarget(input: Record<string, unknown> | undefined): string {
  if (!input || typeof input !== 'object') return '';
  for (const key of TARGET_KEYS) {
    const v = input[key];
    if (typeof v === 'string' && v) return v.split('\n')[0].slice(0, 80);
  }
  return '';
}

interface Running {
  child: ChildProcess;
  cancelled: boolean;
  sessionId?: string;
  done: Promise<void>;
}

/** A turn queued behind another on the same session. */
interface Waiting {
  taskId: string;
  cancelled: boolean;
}

const running = new Map<string, Running>();
const waiting = new Set<Waiting>();

const isPlaceholder = (native: string) => native.startsWith('PENDING-');

/** The native part of a canonical id (`device:agent:native`), or the id itself. */
const nativeOf = (id: string) => id.split(':').slice(2).join(':') || id;

function resolveCwd(projectPath: string | undefined): string {
  if (projectPath) {
    try {
      if (fs.statSync(projectPath).isDirectory()) return projectPath;
    } catch { /* fall through */ }
    console.warn(`Project path ${projectPath} does not exist; running in home directory`);
  }
  return os.homedir();
}

/**
 * Run one turn. Resolves null when the turn was cancelled, so the caller sends
 * neither a completion nor an error for it.
 */
export async function runTurn(
  taskId: string,
  prompt: string,
  opts: {
    projectPath?: string;
    resumeSessionId?: string;
    onProgress: ProgressFn;
    onSessionId?: (id: string) => void;
  },
): Promise<TurnResult | null> {
  // Hermes takes no input mid-turn, and two processes resuming one session
  // would interleave its history, so a message sent mid-turn waits its turn.
  // A follow-up under a placeholder id – queued here, or resumed by the server
  // before Hermes named the session – continues the session the turn ahead created.
  let resumeSessionId = opts.resumeSessionId && !isPlaceholder(opts.resumeSessionId) ? opts.resumeSessionId : undefined;
  const wait: Waiting = { taskId, cancelled: false };
  waiting.add(wait);
  try {
    for (let ahead = findTurn(taskId); ahead && !wait.cancelled; ahead = findTurn(taskId)) {
      const turn = running.get(ahead)!;
      await turn.done;
      resumeSessionId ??= turn.sessionId;
    }
  } finally {
    waiting.delete(wait);
  }
  if (wait.cancelled) return null;
  const child = spawn(hermesBin(), buildArgs(resumeSessionId), {
    cwd: resolveCwd(opts.projectPath),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  });
  // A Hermes that exits before reading the prompt closes the pipe; its exit
  // code and stderr report why.
  child.stdin!.on('error', () => {});
  child.stdin!.end(prompt);
  let finished!: () => void;
  const entry: Running = {
    child,
    cancelled: false,
    sessionId: resumeSessionId,
    done: new Promise<void>((resolve) => (finished = resolve)),
  };
  running.set(taskId, entry);

  const reader = new TurnReader(opts.onProgress, (id) => {
    entry.sessionId = id;
    opts.onSessionId?.(id);
  });
  readline.createInterface({ input: child.stdout!, crlfDelay: Infinity }).on('line', (l) => reader.line(l));

  let stderr = '';
  child.stderr!.on('data', (chunk) => {
    stderr += chunk.toString();
    if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024);
  });

  try {
    const exitCode = await new Promise<number>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? 1));
    });
    if (entry.cancelled) return null;
    return reader.finish(exitCode, stderr);
  } finally {
    running.delete(taskId);
    finished();
  }
}

/**
 * The Hermes session a canonical task id names, or undefined while it still
 * carries the server's `PENDING-` placeholder.
 */
export function existingSessionId(taskId: string): string | undefined {
  const native = taskId.split(':').slice(2).join(':');
  return native && !isPlaceholder(native) ? native : undefined;
}

/**
 * The server cancels by canonical id (`device:agent:native`). A new session's
 * id changes from its placeholder to the Hermes id mid-turn, so match either
 * the task id the turn started under or the Hermes session id.
 */
export function findTurn(id: string): string | undefined {
  if (running.has(id)) return id;
  const native = nativeOf(id);
  for (const [taskId, entry] of running) {
    if (entry.sessionId === native) return taskId;
  }
  return undefined;
}

/** Stops the session's running turn and drops any turns queued behind it. */
export function cancelTurn(id: string): void {
  const taskId = findTurn(id);
  const entry = taskId ? running.get(taskId) : undefined;
  const session = new Set([nativeOf(id), entry?.sessionId]);
  for (const w of waiting) {
    if (w.taskId === id || w.taskId === taskId || session.has(nativeOf(w.taskId))) w.cancelled = true;
  }
  if (!entry) return;
  entry.cancelled = true;
  entry.child.kill('SIGTERM');
  setTimeout(() => {
    if (entry.child.exitCode === null && entry.child.signalCode === null) entry.child.kill('SIGKILL');
  }, 2000).unref();
}

/** Every task with a turn running or queued, for the server's busy check. */
export function runningTaskIds(): string[] {
  const queued = [...waiting].filter((w) => !w.cancelled).map((w) => w.taskId);
  return [...new Set([...running.keys(), ...queued])];
}

export function cancelAll(): void {
  for (const w of waiting) w.cancelled = true;
  for (const taskId of [...running.keys()]) cancelTurn(taskId);
}
