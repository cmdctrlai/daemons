import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { wireDaemon } from './daemon';
import { History } from './history';
import { PerplexityRunner, TurnSink } from './runner';

// Fake CLI. Prompt picks the scenario:
//  QUICK: a short turn that completes after 300 ms.
//  SLOW: runs until SIGINT, confirms with turn.cancelled.
//  ERRSTOP: on SIGINT the stop request fails: an `error` event (no turn.cancelled), exit 7.
const dir = mkdtempSync(join(tmpdir(), 'pplx-r3-'));
const LOG = join(dir, 'calls.jsonl');
const FAKE = join(dir, 'perplexity');
writeFileSync(FAKE, `#!/usr/bin/env node
const fs = require('fs');
const argv = process.argv.slice(2);
const log = (o) => fs.appendFileSync('${LOG}', JSON.stringify({ pid: process.pid, argv, ...o }) + '\\n');
const emit = (e) => process.stdout.write(JSON.stringify({ schema_version: 1, ...e }) + '\\n');
if (argv[1] === 'session' && argv[2] === 'stop') { log({}); process.stdout.write('{}\\n'); process.exit(0); }
let prompt = '';
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  log({ prompt });
  const ri = argv.indexOf('--resume');
  const thread = ri >= 0 ? argv[ri + 1] : 'thread-' + process.pid;
  emit({ type: 'session.started', thread_id: thread, resumed: ri >= 0 });
  emit({ type: 'turn.started', turn_key: 't' });
  emit({ type: 'item.started', turn_key: 't', item: { id: 's', kind: 'step', title: 'Work', tool_name: 'x' } });
  if (prompt.includes('QUICK')) {
    setTimeout(() => {
      emit({ type: 'item.completed', turn_key: 't', item: { id: 'a', kind: 'answer_markdown', markdown: 'done' } });
      emit({ type: 'turn.completed', turn_key: 't', status: 'completed' });
      process.exit(0);
    }, 300);
    return;
  }
  process.on('SIGINT', () => {
    log({ sigint: true });
    if (prompt.includes('ERRSTOP')) {
      emit({ type: 'error', error: 'could not reach Perplexity to stop the turn', code: 'service_unavailable', recovery: 'retry', thread_id: thread });
      process.exit(7);
    }
    emit({ type: 'turn.cancelled', turn_key: 't', by: 'exec' });
    process.exit(130);
  });
  setInterval(() => {}, 1000);
});
`, { mode: 0o755 });

const calls = () => existsSync(LOG) ? readFileSync(LOG, 'utf-8').trim().split('\n').map((l) => JSON.parse(l)) : [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 250 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
  if (!ok()) throw new Error('timed out waiting');
}

it('the server still sees the session running while a queued reply runs in Perplexity (so Stop stays offered)', async () => {
  const h: Record<string, any> = {};
  const client = {
    onTaskStart: (f: any) => { h.start = f; }, onTaskResume: (f: any) => { h.resume = f; },
    onTaskCancel: (f: any) => { h.cancel = f; }, onSessionStop: (f: any) => { h.stop = f; },
    onGetMessages: () => {}, sendEvent: () => {},
  };
  wireDaemon(client as any, new PerplexityRunner(FAKE, () => {}), new History(join(dir, 'h')));
  // Server model (cmdctrl-api): sendMessageToDaemon MarkTaskRunning(T) per message;
  // TASK_COMPLETE / WAIT_FOR_USER / ERROR on T MarkTaskComplete(T) and broadcast typing:false,
  // which hides the web StopBar (SplitPane.tsx `isTyping && controls.canStop`). PROGRESS/OUTPUT do not re-mark it.
  let serverRunning = false;
  const T = 'dev:perplexity:thread-q';
  const events: string[] = [];
  const dispatch = (tag: string, message: string) => {
    serverRunning = true;
    const x: any = { taskId: T, sessionId: 'thread-q', message, projectPath: dir };
    for (const k of ['progress', 'output']) x[k] = () => events.push(`${tag}:${k}`);
    for (const k of ['complete', 'waitForUser', 'error']) x[k] = () => { events.push(`${tag}:${k}`); serverRunning = false; };
    return h.resume(x);
  };
  const a = dispatch('A', 'QUICK first');
  await until(() => events.includes('A:progress'));
  const b = dispatch('B', 'SLOW second, sent mid-turn');
  await until(() => events.includes('B:progress'));
  const bPid = calls().find((c) => String(c.prompt).includes('SLOW')).pid as number;
  const bRunningInPerplexity = alive(bPid);
  const runningAsServerSeesIt = serverRunning;
  process.kill(bPid, 'SIGINT');
  await Promise.all([a, b]);
  expect({ bRunningInPerplexity, runningAsServerSeesIt }).toEqual({ bRunningInPerplexity: true, runningAsServerSeesIt: true });
});

it('a stop whose CLI reports an error instead of turn.cancelled still asks Perplexity to stop the session', async () => {
  const runner = new PerplexityRunner(FAKE, () => {});
  const seen: string[] = [];
  const sink: TurnSink = { progress: () => seen.push('progress'), output: () => {}, complete: () => {}, waitForUser: () => {}, error: () => {} };
  const done = runner.run('t-err', { prompt: 'ERRSTOP', cwd: dir }, sink);
  await until(() => seen.length > 0);
  const thread = 'thread-' + calls().find((c) => c.prompt === 'ERRSTOP').pid;
  expect(runner.cancel('t-err')).toBe(true);
  await done;
  await new Promise((r) => setTimeout(r, 300));
  const stops = calls().filter((c) => c.argv[1] === 'session').map((c) => c.argv);
  // headless-exec.md: "a confirmed stop emits turn.cancelled. Without that event, check whether the session is still running".
  expect(stops).toEqual([['computer', 'session', 'stop', thread, '-y', '--json']]);
});
