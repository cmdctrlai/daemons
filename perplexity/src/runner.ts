/**
 * Runs one turn as `perplexity computer exec --json` and feeds its NDJSON
 * stream through a TurnTranslator into a task handle.
 *
 * The agent runs in Perplexity's cloud and keeps running (and billing) after
 * the CLI exits, so a stop is a SIGINT – the CLI then asks the server to stop
 * the turn – never a SIGKILL, and a run that started a session is never rerun.
 */

import { spawn, ChildProcess } from 'child_process';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import * as readline from 'readline';
import { ExecEvent, TurnAction, TurnTranslator } from './events';

export interface TurnSink {
  sessionStarted?(threadId: string): void;
  progress(action: string, target: string): void;
  output(text: string): void;
  complete(result: string): void;
  waitForUser(prompt: string, result: string, options?: Array<{ label: string }>): void;
  /** `answer` is what the turn answered before it failed, if anything. */
  error(message: string, answer?: string): void;
}

export interface TurnRequest {
  prompt: string;
  /** Folder the CLI runs in, and the session folder for a new session on this device. */
  cwd: string;
  /** Start the new session in Perplexity Cloud instead of on this device. */
  cloud?: boolean;
  /** Thread to follow up in; omitted for a new session. */
  resume?: string;
  /** Files to attach to the prompt. */
  attachments?: string[];
}

export interface TurnOutcome {
  threadId: string;
  /** The turn-ending action the sink received, or null if the turn was stopped. */
  final: TurnAction | null;
}

interface Running {
  taskId: string;
  /** The thread a reply resumes, known before its CLI reports the session. */
  resume?: string;
  child: ChildProcess;
  translator: TurnTranslator;
  stopping: boolean;
  done: Promise<unknown>;
}

/** Grace period for the CLI to confirm a stop before a second SIGINT stops it waiting. */
const STOP_GRACE_MS = 15_000;
/** How long a shutdown waits for stopped turns and their session stops. */
const SHUTDOWN_WAIT_MS = 20_000;

/** What a turn the daemon refused to start while shutting down ends with. */
export const SHUTTING_DOWN = 'The daemon was shutting down, so this was not sent to Perplexity. Send it again.';

/** The perplexity.ai page for a session. */
export function sessionUrl(threadId: string): string {
  return `https://www.perplexity.ai/computer/tasks/${threadId}`;
}

export function unconfirmedStop(webUrl: string): string {
  const where = webUrl ? `Stop it at ${webUrl}` : 'Stop it on perplexity.ai';
  return `Perplexity didn't confirm the stop, so the turn may still be running. ${where}.`;
}

export function findPerplexity(): string {
  if (process.env.PERPLEXITY_CLI_PATH) return process.env.PERPLEXITY_CLI_PATH;
  const local = join(homedir(), '.local', 'bin', 'perplexity');
  return existsSync(local) ? local : 'perplexity';
}

export function execArgs(req: TurnRequest): string[] {
  const args = ['computer', 'exec', '--json', '--on-interaction', 'deny'];
  if (req.resume) args.push('--resume', req.resume);
  else if (req.cloud) args.push('--device', 'cloud');
  else args.push('-C', req.cwd);
  for (const file of req.attachments ?? []) args.push('--attach', file);
  args.push('-');
  return args;
}

export class PerplexityRunner {
  /** Keyed per run: the server can send a follow-up with the same task ID while a turn runs. */
  private running = new Map<number, Running>();
  private nextRun = 0;
  private pendingStops = new Set<Promise<boolean>>();
  /** Set by stopAll: the daemon is going away, so nothing new may start a cloud turn. */
  private closing = false;

  constructor(
    private readonly bin: string = findPerplexity(),
    private readonly log: (msg: string) => void = (m) => console.log(m),
  ) {}

  /** True once stopAll has been called. */
  get closed(): boolean {
    return this.closing;
  }

  run(taskId: string, req: TurnRequest, sink: TurnSink): Promise<TurnOutcome> {
    if (this.closing) {
      sink.error(SHUTTING_DOWN);
      return Promise.resolve({ threadId: '', final: { kind: 'error', message: SHUTTING_DOWN } });
    }
    const translator = new TurnTranslator();
    const args = execArgs(req);
    this.log(`[${taskId}] spawn ${this.bin} ${args.join(' ')} (cwd ${req.cwd})`);

    const runId = this.nextRun++;
    let resolveDone!: (o: TurnOutcome) => void;
    const done = new Promise<TurnOutcome>((r) => { resolveDone = r; });
    {
      let final: TurnAction | null = null;
      const child = spawn(this.bin, args, { cwd: req.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
      const entry: Running = { taskId, resume: req.resume, child, translator, stopping: false, done };
      this.running.set(runId, entry);

      // A stopped turn ends as a completion with the answer so far, and only one
      // turn-ending action ever reaches the sink.
      const end = (a: TurnAction) => {
        if (final) return;
        final = a;
        if (a.kind === 'complete') sink.complete(a.result);
        else if (a.kind === 'wait') sink.waitForUser(a.prompt, a.result, a.options);
        else if (a.kind === 'error') sink.error(a.message, translator.answer);
      };
      const apply = (actions: TurnAction[]) => {
        for (const a of actions) {
          if (a.kind === 'session') sink.sessionStarted?.(a.threadId);
          else if (entry.stopping) continue;
          else if (a.kind === 'progress') sink.progress(a.action, a.target);
          else if (a.kind === 'output') sink.output(a.text);
          else end(a);
        }
      };

      readline.createInterface({ input: child.stdout!, crlfDelay: Infinity }).on('line', (line) => {
        this.log(`[${taskId}] ndjson: ${line.length > 400 ? line.slice(0, 400) + '…' : line}`);
        let event: ExecEvent;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (event && typeof event.type === 'string') apply(translator.handle(event));
      });

      child.stderr!.on('data', (d) => this.log(`[${taskId}] stderr: ${String(d).trimEnd()}`));

      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        this.running.delete(runId);
        resolveDone({ threadId: translator.threadId, final });
      };

      child.on('error', (err) => {
        end({ kind: 'error', message: `Could not run the Perplexity CLI (${this.bin}): ${err.message}. Install it with: curl -fsSL https://releases.perplexity.ai/install.sh | sh` });
        settle();
      });

      child.on('close', async (code) => {
        this.log(`[${taskId}] exit ${code}`);
        if (!entry.stopping) {
          apply(translator.finish(code));
        } else if (!translator.turnEnded && (translator.threadId || req.resume)) {
          // No turn end seen (an `error` event is the run failing, not the turn ending),
          // so the cloud turn may still be running: stop it, and say so if that fails.
          const thread = translator.threadId || req.resume!;
          const stopped = await this.stopSession(thread);
          end(stopped
            ? { kind: 'complete', result: translator.answer }
            : { kind: 'error', message: unconfirmedStop(translator.webUrl || sessionUrl(thread)) });
        } else {
          end({ kind: 'complete', result: translator.answer });
        }
        settle();
      });

      child.stdin!.on('error', () => { /* the CLI exited before reading the prompt; 'close' reports why */ });
      child.stdin!.end(req.prompt);
    }
    return done;
  }

  /**
   * Stop a running turn by task ID or Perplexity thread ID; it then ends as a
   * completion with the answer so far. Returns false if none matched.
   */
  cancel(id: string): boolean {
    let matched = false;
    for (const entry of this.running.values()) {
      const thread = entry.translator.threadId || entry.resume;
      if (entry.taskId === id || (thread && thread === id)) {
        this.stop(entry);
        matched = true;
      }
    }
    return matched;
  }

  /** Stop every running turn and wait, up to a limit, for them and their session stops to finish. */
  async stopAll(): Promise<void> {
    this.closing = true;
    const runs = [...this.running.values()];
    runs.forEach((entry) => this.stop(entry));
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((r) => { timer = setTimeout(r, SHUTDOWN_WAIT_MS); });
    await Promise.race([
      (async () => {
        await Promise.all(runs.map((e) => e.done));
        await Promise.all([...this.pendingStops]);
      })(),
      limit,
    ]);
    clearTimeout(timer);
  }

  private stop(entry: Running): void {
    if (entry.stopping) return;
    entry.stopping = true;
    this.log(`[${entry.taskId}] stopping`);
    entry.child.kill('SIGINT');
    const timer = setTimeout(() => {
      if (entry.child.exitCode === null && entry.child.signalCode === null) entry.child.kill('SIGINT');
    }, STOP_GRACE_MS);
    timer.unref();
    entry.child.once('close', () => clearTimeout(timer));
  }

  /** Ask Perplexity to stop a session's running turn, without a CLI run to interrupt. True if it did. */
  stopSession(threadId: string): Promise<boolean> {
    const child = spawn(this.bin, ['computer', 'session', 'stop', threadId, '-y', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout!.on('data', (d) => { out += d; });
    child.stderr!.on('data', (d) => { out += d; });
    child.on('error', (err) => this.log(`[stop ${threadId}] session stop failed: ${err.message}`));
    const done = new Promise<boolean>((resolve) => {
      child.on('error', () => resolve(false));
      child.on('close', (code) => {
        this.log(`[stop ${threadId}] session stop exit ${code}: ${out.trim().slice(0, 300)}`);
        resolve(code === 0);
      });
    });
    this.pendingStops.add(done);
    void done.then(() => this.pendingStops.delete(done));
    return done;
  }
}
