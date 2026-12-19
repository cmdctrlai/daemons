import { tmpdir } from 'os';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { wireDaemon } from './daemon';
import { History } from './history';
import { PerplexityRunner } from './runner';

const SCRATCH = tmpdir();
const SLOW = join(__dirname, 'testing', 'fake-perplexity-slow.js');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function harness(fakeBody?: string) {
  const h: Record<string, any> = {};
  const sent: unknown[][] = [];
  const client = {
    onTaskStart: (f: any) => { h.start = f; }, onTaskResume: (f: any) => { h.resume = f; },
    onTaskCancel: (f: any) => { h.cancel = f; }, onSessionStop: (f: any) => { h.stop = f; },
    onGetMessages: () => {}, sendEvent: (...a: unknown[]) => sent.push(a),
  };
  const dir = mkdtempSync(join(SCRATCH, 'h-'));
  const log = join(dir, 'calls.jsonl');
  const bin = join(dir, 'perplexity');
  if (fakeBody) writeFileSync(bin, fakeBody.replace(/__LOG__/g, log), { mode: 0o755 });
  else writeFileSync(bin, `#!/bin/sh\nFAKE_LOG='${log}' exec '${SLOW}' "$@"\n`, { mode: 0o755 });
  const runner = new PerplexityRunner(bin, () => {});
  wireDaemon(client as any, runner, new History(join(dir, 'h')));
  const events: string[] = [];
  const handle = (tag: string, extra: Record<string, unknown>) => {
    const x: any = { projectPath: dir, ...extra };
    for (const k of ['sessionStarted', 'progress', 'output', 'complete', 'waitForUser', 'error']) {
      x[k] = (...a: unknown[]) => events.push(`${tag}:${k}:${String(a[0]).slice(0, 80)}`);
    }
    return x;
  };
  const calls = () => existsSync(log) ? readFileSync(log, 'utf-8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { h, sent, events, handle, calls, runner, dir };
}

// Shutdown (SIGINT/SIGTERM, or auto-update's onBeforeUpdate) calls runner.stopAll(). A reply queued
// behind the running turn is not dropped, so stopping the turn starts the reply as a new cloud turn
// while the daemon exits: a billed Perplexity turn nobody follows and nobody can stop from CmdCtrl.
it('shutdown with a reply waiting does not start a new Perplexity turn', async () => {
  const r = harness();
  const T = 'dev:perplexity:PENDING-55555555-5555-4555-8555-555555555555';
  const a = r.h.start(r.handle('A', { taskId: T, instruction: 'first' }));
  await sleep(400);
  const thread = r.events.find((e) => e.startsWith('A:sessionStarted:'))!.split(':')[2];
  const b = r.h.resume(r.handle('B', { taskId: `dev:perplexity:${thread}`, sessionId: thread, message: 'second' }));
  await sleep(100);
  await r.runner.stopAll(); // what start.ts's shutdown awaits before process.exit(0)
  await sleep(300);
  const execs = r.calls().filter((c) => c.argv[1] === 'exec' && 'prompt' in c);
  // cleanup: stop any CLI the daemon left running, by the PID it logged
  for (const c of execs) { try { process.kill(c.pid, 'SIGINT'); } catch { /* already gone */ } }
  await Promise.all([a, b]);
  expect(execs.map((c) => c.prompt)).toEqual(['first']);
});

// A stop the CLI could not confirm falls back to `computer session stop`. If that fails too
// (exit 7, temporarily unavailable), the cloud turn keeps running and billing, yet the task is
// ended as a normal completion: the apps drop Stop and the user is never told.
const UNCONFIRMED = `#!/usr/bin/env node
const fs = require('fs');
const argv = process.argv.slice(2);
const emit = (e) => process.stdout.write(JSON.stringify({ schema_version: 1, ...e }) + '\\n');
fs.appendFileSync('__LOG__', JSON.stringify({ pid: process.pid, argv }) + '\\n');
if (argv[1] === 'session' && argv[2] === 'stop') {
  process.stdout.write(JSON.stringify({ error: 'service unavailable', code: 'service_unavailable', recovery: 'retry' }) + '\\n');
  process.exit(7);
}
process.stdin.resume(); process.stdin.on('end', () => {
  emit({ type: 'session.started', thread_id: '00000000-0000-4000-8000-0000000000aa', web_url: 'https://x/aa', resumed: false });
  emit({ type: 'item.started', turn_key: 't', item: { id: 's', kind: 'step', title: 'Work', tool_name: 'x' } });
  process.on('SIGINT', () => process.exit(130)); // no turn.cancelled: the stop is not confirmed
  setInterval(() => {}, 1000);
});
`;

it('a stop that Perplexity never confirmed is not reported as a normal completion', async () => {
  const r = harness(UNCONFIRMED);
  const T = 'dev:perplexity:PENDING-66666666-6666-4666-8666-666666666666';
  const a = r.h.start(r.handle('A', { taskId: T, instruction: 'first' }));
  await sleep(400);
  r.h.stop({ taskId: T, sessionId: '00000000-0000-4000-8000-0000000000aa' });
  await a;
  await sleep(500);
  const stops = r.calls().filter((c) => c.argv[1] === 'session');
  const ends = r.events.filter((e) => /:(complete|waitForUser|error):/.test(e));
  // session stop ran and failed (exit 7); the task still ended as a plain completion
  expect({ stops: stops.length, ends }).toEqual({ stops: 1, ends: [expect.stringMatching(/^A:error:/)] });
});

// A first turn that fails before Perplexity reports a session (not signed in) while a reply waits:
// the error is held back behind the reply and, with no thread to record it under, dropped. The user
// sees only "never started this session" and never learns they must sign in.
const LATE_SIGNIN = `#!/usr/bin/env node
const fs = require('fs');
const argv = process.argv.slice(2);
fs.appendFileSync('__LOG__', JSON.stringify({ pid: process.pid, argv }) + '\\n');
process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => {
  process.stdout.write(JSON.stringify({ schema_version: 1, seq: 1, type: 'error', error: 'not signed in: run perplexity login first', code: 'sign_in_required', recovery: 'sign_in' }) + '\\n');
  process.exit(3);
}, 500));
`;

it('a sign-in failure is shown even when a reply was sent before it', async () => {
  const r = harness(LATE_SIGNIN);
  const T = 'dev:perplexity:PENDING-77777777-7777-4777-8777-777777777777';
  const a = r.h.start(r.handle('A', { taskId: T, instruction: 'first' }));
  await sleep(100);
  const b = r.h.start(r.handle('B', { taskId: T, instruction: 'also this' }));
  await Promise.all([a, b]);
  expect(r.events.filter((e) => /:(complete|error|waitForUser):/.test(e))).toEqual([expect.stringMatching(/not signed in/)]);
});
