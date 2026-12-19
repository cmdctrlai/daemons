import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { wireDaemon } from './daemon';
import { History } from './history';
import { PerplexityRunner, TurnSink } from './runner';

const FAKE2 = join(mkdtempSync(join(tmpdir(), 'pplx-fake2-')), 'fake2.js');
writeFileSync(FAKE2, "#!/usr/bin/env node\n// Scenario fake. LOG env via wrapper. Prompts:\n//  BUSYREJECT: for --resume, reject immediately (exit 2, invalid_request) as a CLI would for a session with a running turn\n//  SLOW: run until SIGINT, confirm with turn.cancelled\n//  UNAVAIL: session.started then error status_unavailable exit 1 (cloud turn still running)\n//  STUBBORN: on SIGINT exit 130 without confirming\nconst fs = require('fs');\nconst argv = process.argv.slice(2);\nconst log = (o) => process.env.FAKE_PPLX_LOG && fs.appendFileSync(process.env.FAKE_PPLX_LOG, JSON.stringify({ pid: process.pid, argv, ...o }) + '\\n');\nlet seq = 0;\nconst emit = (e) => process.stdout.write(JSON.stringify({ schema_version: 1, seq: ++seq, ...e }) + '\\n');\nif (argv[1] === 'session' && argv[2] === 'stop') { log({}); process.stdout.write('{}\\n'); process.exit(0); }\nlet prompt = '';\nprocess.stdin.on('data', (d) => { prompt += d; });\nprocess.stdin.on('end', () => {\n  log({ prompt });\n  const ri = argv.indexOf('--resume');\n  const thread = ri >= 0 ? argv[ri + 1] : 'thread-' + process.pid;\n  const web_url = 'https://www.perplexity.ai/computer/tasks/' + thread;\n  if (prompt.includes('BUSYREJECT')) {\n    emit({ type: 'error', error: 'the session is busy', code: 'invalid_request' });\n    process.exit(2);\n  }\n  emit({ type: 'session.started', thread_id: thread, web_url, resumed: ri >= 0 });\n  emit({ type: 'turn.started', turn_key: 't1' });\n  emit({ type: 'item.completed', turn_key: 't1', item: { id: 's1', kind: 'step', title: 'Read', tool_name: 'read_file', status: 'completed' } });\n  if (prompt.includes('UNAVAIL')) {\n    emit({ type: 'error', error: 'accepted, status unreadable', code: 'status_unavailable', thread_id: thread, web_url });\n    process.exit(1);\n  }\n  process.on('SIGINT', () => {\n    log({ sigint: true });\n    if (prompt.includes('SLOW')) emit({ type: 'turn.cancelled', turn_key: 't1', by: 'exec' });\n    process.exit(130);\n  });\n  setInterval(() => {}, 1000);\n});\n", { mode: 0o755 });

function harness() {
  const handlers: Record<string, (...a: any[]) => any> = {};
  const sent: unknown[][] = [];
  const client = {
    onTaskStart: (h: any) => { handlers.start = h; },
    onTaskResume: (h: any) => { handlers.resume = h; },
    onTaskCancel: (h: any) => { handlers.cancel = h; },
    onSessionStop: (h: any) => { handlers.stop = h; },
    onGetMessages: (h: any) => { handlers.messages = h; },
    sendEvent: (...args: unknown[]) => sent.push(args),
  };
  const dir = mkdtempSync(join(tmpdir(), 'pplx-refute-'));
  const log = join(dir, 'calls.jsonl');
  const wrapper = join(dir, 'perplexity');
  writeFileSync(wrapper, `#!/bin/sh\nFAKE_PPLX_LOG='${log}' exec '${FAKE2}' "$@"\n`, { mode: 0o755 });
  wireDaemon(client as any, new PerplexityRunner(wrapper, () => {}), new History(join(dir, 'h')));
  const calls: Array<{ kind: string; args: unknown[] }> = [];
  const handle = (extra: Record<string, unknown>) => {
    const h: any = { ...extra };
    for (const k of ['sessionStarted', 'progress', 'output', 'complete', 'waitForUser', 'error']) {
      h[k] = (...args: unknown[]) => calls.push({ kind: `${extra.tag}:${k}`, args });
    }
    return h;
  };
  const invocations = () => existsSync(log)
    ? readFileSync(log, 'utf-8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { handlers, sent, calls, handle, invocations };
}

async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 250 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
  if (!ok()) throw new Error('timed out waiting');
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe('Stop stops the Perplexity turn', () => {
  it('a follow-up sent while a turn runs (same canonical task id) must not make the running turn unstoppable', async () => {
    const h = harness();
    const proj = mkdtempSync(join(tmpdir(), 'pplx-proj-'));
    const T = 'dev:perplexity:thread-x';
    // Turn A: a long-running resumed turn on thread-x.
    const a = h.handlers.resume(h.handle({ tag: 'A', taskId: T, sessionId: 'thread-x', message: 'SLOW work', projectPath: proj }));
    await until(() => h.calls.some((c) => c.kind === 'A:output'));
    const pidA = h.invocations()[0].pid as number;
    // The server sends every task_resume for a session with its canonical id; the user sends a follow-up mid-turn,
    // and Perplexity refuses it because the session is busy.
    const b = h.handlers.resume(h.handle({ tag: 'B', taskId: T, sessionId: 'thread-x', message: 'BUSYREJECT', projectPath: proj }));
    await new Promise((r) => setTimeout(r, 200));
    // The user presses Stop.
    h.handlers.stop({ taskId: T, sessionId: 'thread-x' });
    await new Promise((r) => setTimeout(r, 500));
    const stillRunning = alive(pidA);
    const sessionStops = h.invocations().filter((i) => i.argv[1] === 'session');
    if (stillRunning) process.kill(pidA, 'SIGINT');
    await Promise.all([a, b]);
    // Expected: turn A got SIGINT (or a session stop was issued) and no fake TASK_COMPLETE was sent.
    expect({ stillRunning, sessionStops: sessionStops.length, sent: h.sent }).toEqual({ stillRunning: false, sessionStops: 0, sent: [] });
  });

  it('a stop for a turn the CLI no longer follows (status_unavailable) must ask Perplexity to stop it', async () => {
    const h = harness();
    const proj = mkdtempSync(join(tmpdir(), 'pplx-proj-'));
    const T = 'dev:perplexity:PENDING-9';
    await h.handlers.start(h.handle({ tag: 'A', taskId: T, instruction: 'UNAVAIL', projectPath: proj }));
    const thread = (h.calls.find((c) => c.kind === 'A:sessionStarted')!.args[0]) as string;
    // The cloud turn is still running; the user presses Stop.
    h.handlers.stop({ taskId: `dev:perplexity:${thread}`, sessionId: thread });
    await new Promise((r) => setTimeout(r, 500));
    const sessionStops = h.invocations().filter((i) => i.argv[1] === 'session').map((i) => i.argv);
    expect(sessionStops).toEqual([['computer', 'session', 'stop', thread, '-y', '--json']]);
  });

  it('stopAll waits for the session stop of a CLI that exits without confirming', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pplx-stopall-'));
    const log = join(dir, 'calls.jsonl');
    const wrapper = join(dir, 'perplexity');
    writeFileSync(wrapper, `#!/bin/sh\nFAKE_PPLX_LOG='${log}' exec '${FAKE2}' "$@"\n`, { mode: 0o755 });
    const runner = new PerplexityRunner(wrapper, () => {});
    const outputs: string[] = [];
    const sink: TurnSink = { progress: () => {}, output: (t) => outputs.push(t), complete: () => {}, waitForUser: () => {}, error: () => {} };
    void runner.run('t', { prompt: 'STUBBORN', cwd: dir }, sink);
    await until(() => outputs.length > 0);
    await runner.stopAll();
    // Resolving means the daemon may exit now: the session stop must already have run.
    const argv = readFileSync(log, 'utf-8').trim().split('\n').map((l) => JSON.parse(l).argv);
    expect(argv.filter((a: string[]) => a[1] === 'session')).toEqual([['computer', 'session', 'stop', 'thread-' + JSON.parse(readFileSync(log, 'utf-8').split('\n')[0]).pid, '-y', '--json']]);
  });
});
