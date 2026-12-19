import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { wireDaemon } from './daemon';
import { History } from './history';
import { PerplexityRunner } from './runner';

// Fake (testing/fake-perplexity-slow.js): every exec runs until SIGINT; LATE delays session.started; a --resume id that is not a
// session ID exits 2 invalid_arguments, as the real CLI does for `--resume PENDING-abc`.
const FAKE = join(__dirname, 'testing', 'fake-perplexity-slow.js');

function harness() {
  const h: Record<string, any> = {};
  const sent: unknown[][] = [];
  const client = {
    onTaskStart: (f: any) => { h.start = f; }, onTaskResume: (f: any) => { h.resume = f; },
    onTaskCancel: (f: any) => { h.cancel = f; }, onSessionStop: (f: any) => { h.stop = f; },
    onGetMessages: () => {}, sendEvent: (...a: unknown[]) => sent.push(a),
  };
  const dir = mkdtempSync(join(tmpdir(), 'pplx-r4-'));
  const log = join(dir, 'calls.jsonl');
  const wrapper = join(dir, 'perplexity');
  writeFileSync(wrapper, `#!/bin/sh\nFAKE_LOG='${log}' exec '${FAKE}' "$@"\n`, { mode: 0o755 });
  wireDaemon(client as any, new PerplexityRunner(wrapper, () => {}), new History(join(dir, 'h')));
  const events: string[] = [];
  const handle = (tag: string, extra: Record<string, unknown>) => {
    const x: any = { projectPath: dir, ...extra };
    for (const k of ['sessionStarted', 'progress', 'output', 'complete', 'waitForUser', 'error']) {
      x[k] = (...a: unknown[]) => events.push(`${tag}:${k}:${String(a[0]).slice(0, 60)}`);
    }
    return x;
  };
  // One line per CLI run (signal lines from the same run are left out).
  const invocations = () => existsSync(log)
    ? readFileSync(log, 'utf-8').trim().split('\n').map((l) => JSON.parse(l)).filter((i) => 'prompt' in i || i.argv[1] === 'session') : [];
  return { h, sent, events, handle, invocations, dir };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The server sends task_start, not task_resume, for a reply to an app-created session that is not
// in the daemon's session cache until 5s after creation (session_handlers.go: HasMessages =
// time.Since(createdAt) > 5s). The Perplexity daemon reports no sessions, so a quick reply arrives
// as a second task_start with the same canonical PENDING task id.
it('a reply sent in the first 5s (a second task_start, same task id) does not start a second Perplexity session', async () => {
  const r = harness();
  const T = 'dev:perplexity:PENDING-11111111-1111-4111-8111-111111111111';
  const a = r.h.start(r.handle('A', { taskId: T, instruction: 'first' }));
  await sleep(400);
  const b = r.h.start(r.handle('B', { taskId: T, instruction: 'also do this' }));
  await sleep(400);
  // The reply waits behind the first turn instead of starting a second session.
  expect(r.invocations().filter((i) => i.argv[1] === 'exec').map((i) => i.argv.includes('--resume'))).toEqual([false]);
  r.h.stop({ taskId: T, sessionId: '' });
  await Promise.all([a, b]);
  // Stop drops it, so no other session is ever started, and the shared task ends once.
  expect(r.invocations().filter((i) => i.argv[1] === 'exec')).toHaveLength(1);
  expect(r.events.filter((e) => /:(complete|error):/.test(e))).toEqual(['B:complete:']);
});

it('a reply sent in the first 5s runs as --resume of the session once the first turn ends', async () => {
  const r = harness();
  const T = 'dev:perplexity:PENDING-22222222-2222-4222-8222-222222222222';
  const a = r.h.start(r.handle('A', { taskId: T, instruction: 'first' }));
  await sleep(400);
  const b = r.h.start(r.handle('B', { taskId: T, instruction: 'also do this' }));
  await sleep(200);
  const thread = r.events.find((e) => e.startsWith('A:sessionStarted:'))!.split(':')[2];
  const [first] = r.invocations();
  process.kill(first.pid, 'SIGINT'); // the first turn ends on its own
  await a;
  for (let i = 0; i < 100 && r.invocations().filter((x) => x.argv[1] === 'exec').length < 2; i++) await sleep(20);
  const second = r.invocations().filter((x) => x.argv[1] === 'exec')[1];
  expect(second.argv).toEqual(expect.arrayContaining(['--resume', thread]));
  process.kill(second.pid, 'SIGINT');
  await b;
});

// A reply after 5s but before SESSION_STARTED resolved the PENDING id: the server sends
// task_resume with session_id "PENDING-…" and the PENDING canonical task id.
it('a reply sent before the first turn reports its session does not end the running first turn', async () => {
  const r = harness();
  const P = 'PENDING-22222222-2222-4222-8222-222222222222';
  const T = `dev:perplexity:${P}`;
  const a = r.h.start(r.handle('A', { taskId: T, instruction: 'LATE first' }));
  await sleep(200);
  const b = r.h.resume(r.handle('B', { taskId: T, sessionId: P, message: 'also do this' }));
  await sleep(1200);
  const endsWhileARuns = r.events.filter((e) => /:(complete|waitForUser|error):/.test(e));
  const aRunning = r.invocations().some((i) => i.argv[1] === 'exec' && i.prompt === 'LATE first');
  r.h.stop({ taskId: T, sessionId: '' });
  await Promise.all([a, b]);
  // Any ERROR/TASK_COMPLETE on T makes the server MarkTaskComplete and clear typing, hiding Stop
  // while turn A keeps running in Perplexity's cloud; the reply is also lost.
  expect({ aRunning, endsWhileARuns }).toEqual({ aRunning: true, endsWhileARuns: [] });
});

it('a reply sent as task_start under the canonical ID, after the thread is known, waits and resumes it', async () => {
  const r = harness();
  const T = 'dev:perplexity:PENDING-33333333-3333-4333-8333-333333333333';
  const a = r.h.start(r.handle('A', { taskId: T, instruction: 'first' }));
  await sleep(400);
  const thread = r.events.find((e) => e.startsWith('A:sessionStarted:'))!.split(':')[2];
  const b = r.h.start(r.handle('B', { taskId: `dev:perplexity:${thread}`, instruction: 'also do this' }));
  await sleep(200);
  expect(r.invocations().filter((i) => i.argv[1] === 'exec')).toHaveLength(1);
  process.kill(r.invocations()[0].pid, 'SIGINT');
  await a;
  for (let i = 0; i < 100 && r.invocations().filter((x) => x.argv[1] === 'exec').length < 2; i++) await sleep(20);
  const second = r.invocations().filter((x) => x.argv[1] === 'exec')[1];
  expect(second.argv).toEqual(expect.arrayContaining(['--resume', thread]));
  process.kill(second.pid, 'SIGINT');
  await b;
});
