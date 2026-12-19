import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { wireDaemon } from './daemon';
import { History } from './history';
import { PerplexityRunner } from './runner';

const FAKE = join(__dirname, 'testing', 'fake-perplexity-stop.js');
const LINK = 'https://www.perplexity.ai/computer/tasks/';

function harness(stopCode = 0) {
  const h: Record<string, any> = {};
  const sent: unknown[][] = [];
  const client = {
    onTaskStart: (f: any) => { h.start = f; }, onTaskResume: (f: any) => { h.resume = f; },
    onTaskCancel: (f: any) => { h.cancel = f; }, onSessionStop: (f: any) => { h.stop = f; },
    onGetMessages: (f: any) => { h.messages = f; }, sendEvent: (...a: unknown[]) => sent.push(a),
  };
  const dir = mkdtempSync(join(tmpdir(), 'pplx-end-'));
  const log = join(dir, 'calls.jsonl');
  const wrapper = join(dir, 'perplexity');
  writeFileSync(wrapper, `#!/bin/sh\nFAKE_STOP_CODE=${stopCode} FAKE_PPLX_LOG='${log}' exec '${FAKE}' "$@"\n`, { mode: 0o755 });
  const runner = new PerplexityRunner(wrapper, () => {});
  const history = new History(join(dir, 'h'));
  wireDaemon(client as any, runner, history);
  const events: string[] = [];
  const handle = (tag: string, extra: Record<string, unknown>) => {
    const x: any = { projectPath: dir, ...extra };
    for (const k of ['sessionStarted', 'progress', 'output', 'complete', 'waitForUser', 'error']) {
      x[k] = (...a: unknown[]) => events.push(`${tag}:${k}:${String(a[0])}`);
    }
    return x;
  };
  const invocations = () => existsSync(log) ? readFileSync(log, 'utf-8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { h, sent, events, handle, invocations, dir, runner, history };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean) { for (let i = 0; i < 250 && !ok(); i++) await sleep(20); if (!ok()) throw new Error('timeout'); }
const ends = (ev: string[]) => ev.filter((e) => /:(complete|waitForUser|error):/.test(e));
const threadOf = (ev: string[]) => ev.find((e) => e.startsWith('A:sessionStarted'))!.split(':')[2];

it('a stop Perplexity never confirmed, with a reply queued, ends the run as an error with the link', async () => {
  const r = harness(1);
  const a = r.h.start(r.handle('A', { taskId: 'dev:perplexity:PENDING-aaaaaaaa-1111-4111-8111-111111111111', instruction: 'STUBBORN work' }));
  await until(() => r.events.some((e) => e.startsWith('A:sessionStarted')));
  const thread = threadOf(r.events);
  const b = r.h.resume(r.handle('B', { taskId: `dev:perplexity:${thread}`, sessionId: thread, message: 'queued reply' }));
  await sleep(100);
  r.h.stop({ taskId: `dev:perplexity:${thread}`, sessionId: thread });
  await Promise.all([a, b]);
  const last = ends(r.events).filter((e) => e.startsWith('B:'));
  expect(last).toHaveLength(1);
  expect(last[0]).toMatch(/^B:error:.*didn't confirm/);
  expect(last[0]).toContain(LINK + thread);
});

it('a stop Perplexity never confirmed, with nothing queued, ends the turn as an error', async () => {
  const r = harness(1);
  const a = r.h.start(r.handle('A', { taskId: 'dev:perplexity:PENDING-aaaaaaaa-2222-4111-8111-111111111111', instruction: 'STUBBORN work' }));
  await until(() => r.events.some((e) => e.startsWith('A:sessionStarted')));
  const thread = threadOf(r.events);
  r.h.stop({ taskId: `dev:perplexity:${thread}`, sessionId: thread });
  await a;
  expect(ends(r.events).some((e) => /:error:.*didn't confirm/.test(e))).toBe(true);
});

it('a stop with no CLI following that Perplexity never confirmed carries the session link', async () => {
  const r = harness(1);
  const thread = 'thread-restart';
  r.h.stop({ taskId: `dev:perplexity:${thread}`, sessionId: thread });
  await until(() => r.sent.length > 0);
  expect(r.sent[0][1]).toBe('ERROR');
  expect(String((r.sent[0][2] as any).error)).toContain(LINK + thread);
});

it('a reply queued at shutdown is neither sent, recorded as sent, nor reported as done', async () => {
  const r = harness(0);
  const a = r.h.start(r.handle('A', { taskId: 'dev:perplexity:PENDING-aaaaaaaa-4444-4111-8111-111111111111', instruction: 'PARTIAL work' }));
  await until(() => r.events.some((e) => e.startsWith('A:sessionStarted')));
  const thread = threadOf(r.events);
  const b = r.h.resume(r.handle('B', { taskId: `dev:perplexity:${thread}`, sessionId: thread, message: 'queued reply' }));
  await sleep(100);
  await r.runner.stopAll();
  await Promise.all([a, b]);
  expect(r.invocations().filter((i) => i.prompt === 'queued reply')).toHaveLength(0);
  expect(r.history.read(thread).map((m) => `${m.role}:${m.content}`)).not.toContain('USER:queued reply');
  const last = ends(r.events).filter((e) => e.startsWith('B:'));
  expect(last).toHaveLength(1);
  expect(last[0]).toMatch(/^B:error:.*shutting down/);
});

it('a new session started at shutdown fails without running or recording it', async () => {
  const r = harness(0);
  await r.runner.stopAll();
  const P = 'PENDING-aaaaaaaa-6666-4111-8111-111111111111';
  await r.h.start(r.handle('A', { taskId: `dev:perplexity:${P}`, instruction: 'late start' }));
  expect(r.invocations()).toHaveLength(0);
  expect(r.history.read(P)).toHaveLength(0);
  expect(ends(r.events)).toHaveLength(1);
  expect(ends(r.events)[0]).toMatch(/^A:error:.*shutting down/);
});

it('a first turn that fails before Perplexity reports a session keeps the prompt under the PENDING id', async () => {
  const r = harness(0);
  const P = 'PENDING-aaaaaaaa-5555-4111-8111-111111111111';
  await r.h.start(r.handle('A', { taskId: `dev:perplexity:${P}`, instruction: 'SIGNIN please do X' }));
  const page = r.h.messages({ sessionId: P, limit: 50 });
  expect(page.messages.map((m: any) => `${m.role}:${m.content}`)).toEqual(['USER:SIGNIN please do X']);
});

it('a first prompt recorded under the PENDING id appears once under the thread id', async () => {
  const r = harness(0);
  const P = 'PENDING-aaaaaaaa-7777-4111-8111-111111111111';
  await r.h.start(r.handle('A', { taskId: `dev:perplexity:${P}`, instruction: 'hello' }));
  const thread = threadOf(r.events);
  expect(r.history.read(thread).map((m) => `${m.role}:${m.content}`)).toEqual(['USER:hello', 'AGENT:echo: hello']);
  expect(r.history.read(P)).toHaveLength(0);
});

// An early reply arrives as a second task_start under the PENDING id, so it runs `--resume` under
// that id; the app, by then holding the canonical id, stops before the resumed CLI reports the session.
it('a stop during an early reply\'s CLI startup stops that turn', async () => {
  const r = harness(0);
  const T = 'dev:perplexity:PENDING-aaaaaaaa-5555-4111-8111-111111111111';
  const a = r.h.start(r.handle('A', { taskId: T, instruction: 'DELAY first' }));
  await sleep(100);
  const b = r.h.start(r.handle('B', { taskId: T, instruction: 'DELAY800 reply' }));
  await until(() => r.invocations().filter((i) => 'prompt' in i).length === 2);
  const thread = threadOf(r.events);
  await sleep(100);
  r.h.stop({ taskId: `dev:perplexity:${thread}`, sessionId: thread });
  await Promise.all([a, b]);
  expect(r.invocations().filter((i) => i.sigint)).toHaveLength(1);
  expect(r.sent).toEqual([]);
  expect(ends(r.events)).not.toContain('B:complete:echo: DELAY800 reply');
});

it('a reply dropped by a stop is not recorded as sent', async () => {
  const r = harness(0);
  const a = r.h.start(r.handle('A', { taskId: 'dev:perplexity:PENDING-aaaaaaaa-6666-4111-8111-111111111111', instruction: 'PARTIAL work' }));
  await until(() => r.events.some((e) => e.startsWith('A:sessionStarted')));
  const thread = threadOf(r.events);
  const b = r.h.resume(r.handle('B', { taskId: `dev:perplexity:${thread}`, sessionId: thread, message: 'queued reply' }));
  await sleep(100);
  r.h.stop({ taskId: `dev:perplexity:${thread}`, sessionId: thread });
  await Promise.all([a, b]);
  expect(r.invocations().filter((i) => i.prompt === 'queued reply')).toHaveLength(0);
  expect(r.history.read(thread).map((m) => `${m.role}:${m.content}`)).toEqual(['USER:PARTIAL work', 'AGENT:partial answer']);
  expect(ends(r.events).filter((e) => e.startsWith('B:'))).toEqual(['B:complete:']);
});

it('an early reply stopped during its CLI startup that Perplexity never confirmed asks it to stop, then says so', async () => {
  const r = harness(1);
  const T = 'dev:perplexity:PENDING-aaaaaaaa-7777-4111-8111-111111111111';
  const a = r.h.start(r.handle('A', { taskId: T, instruction: 'DELAY first' }));
  await sleep(100);
  const b = r.h.start(r.handle('B', { taskId: T, instruction: 'DELAY800 STUBBORN reply' }));
  await until(() => r.invocations().filter((i) => 'prompt' in i).length === 2);
  const thread = threadOf(r.events);
  await sleep(100);
  r.h.stop({ taskId: `dev:perplexity:${thread}`, sessionId: thread });
  await Promise.all([a, b]);
  expect(r.invocations().filter((i) => i.argv[1] === 'session').map((i) => i.argv[3])).toEqual([thread]);
  const last = ends(r.events).filter((e) => e.startsWith('B:'));
  expect(last).toHaveLength(1);
  expect(last[0]).toMatch(/^B:error:.*didn't confirm/);
  expect(last[0]).toContain(LINK + thread);
});

it('a stop Perplexity never confirmed keeps the answer so far in the transcript', async () => {
  const r = harness(1);
  const a = r.h.start(r.handle('A', { taskId: 'dev:perplexity:PENDING-aaaaaaaa-7777-4111-8111-111111111111', instruction: 'ANSWERED work' }));
  await until(() => r.events.some((e) => e.startsWith('A:sessionStarted')));
  const thread = threadOf(r.events);
  await sleep(100);
  r.h.stop({ taskId: `dev:perplexity:${thread}`, sessionId: thread });
  await a;
  expect(ends(r.events)).toEqual([expect.stringMatching(/^A:error:.*didn't confirm/)]);
  expect(r.history.read(thread).map((m: any) => `${m.role}:${m.content}`)).toEqual(['USER:ANSWERED work', 'AGENT:partial answer']);
});

it('a turn that fails after an answer keeps the answer and still ends as the error', async () => {
  const r = harness();
  await r.h.start(r.handle('A', { taskId: 'dev:perplexity:PENDING-aaaaaaaa-8888-4111-8111-111111111111', instruction: 'FAILANS work' }));
  const thread = threadOf(r.events);
  expect(ends(r.events)).toEqual(['A:error:Out of credits.']);
  expect(r.history.read(thread).map((m: any) => `${m.role}:${m.content}`)).toEqual(['USER:FAILANS work', 'AGENT:answer before failure']);
});
