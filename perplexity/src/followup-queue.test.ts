import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { wireDaemon } from './daemon';
import { History } from './history';
import { PerplexityRunner } from './runner';

// Fake CLI: a resumed turn runs until SIGINT; a second exec --resume on the same session
// while one runs is refused (exit 2), the behaviour stop.test.ts's own fake assumes.
const dir = mkdtempSync(join(tmpdir(), 'pplx-r2-'));
const lock = join(dir, 'busy');
const FAKE = join(dir, 'perplexity');
writeFileSync(FAKE, `#!/usr/bin/env node
const fs = require('fs');
const emit = (e) => process.stdout.write(JSON.stringify({ schema_version: 1, ...e }) + '\\n');
const argv = process.argv.slice(2);
const thread = argv[argv.indexOf('--resume') + 1];
process.stdin.resume(); process.stdin.on('end', () => {
  if (fs.existsSync('${lock}')) { emit({ type: 'error', error: 'the session is busy', code: 'invalid_request' }); process.exit(2); }
  fs.writeFileSync('${lock}', '');
  emit({ type: 'session.started', thread_id: thread, resumed: true });
  emit({ type: 'item.started', turn_key: 't', item: { id: 's', kind: 'step', title: 'Work', tool_name: 'x' } });
  process.on('SIGINT', () => { fs.unlinkSync('${lock}'); emit({ type: 'turn.cancelled', turn_key: 't', by: 'exec' }); process.exit(130); });
  setInterval(() => {}, 1000);
});
`, { mode: 0o755 });

it('a reply sent mid-turn does not end the still-running turn for the server', async () => {
  const h: Record<string, any> = {};
  const client = {
    onTaskStart: (f: any) => { h.start = f; }, onTaskResume: (f: any) => { h.resume = f; },
    onTaskCancel: (f: any) => { h.cancel = f; }, onSessionStop: (f: any) => { h.stop = f; },
    onGetMessages: () => {}, sendEvent: () => {},
  };
  wireDaemon(client as any, new PerplexityRunner(FAKE, () => {}), new History(join(dir, 'h')));
  const T = 'dev:perplexity:thread-x';
  const events: string[] = [];
  const handle = (tag: string, message: string) => {
    const x: any = { taskId: T, sessionId: 'thread-x', message, projectPath: dir };
    for (const k of ['progress', 'output', 'complete', 'waitForUser', 'error']) x[k] = (...a: unknown[]) => events.push(`${tag}:${k}:${a[0]}`);
    return x;
  };
  const a = h.resume(handle('A', 'long task'));
  for (let i = 0; i < 100 && !events.length; i++) await new Promise((r) => setTimeout(r, 20));
  const b = h.resume(handle('B', 'also do this'));
  await new Promise((r) => setTimeout(r, 300));
  const whileARuns = events.filter((e) => /:(complete|waitForUser|error):/.test(e));
  h.stop({ taskId: T, sessionId: 'thread-x' });
  await Promise.all([a, b]);
  // Any turn-ending event on T clears the server's running state (MarkTaskComplete,
  // typing false), so the web hides Stop while turn A keeps running and billing.
  expect(whileARuns).toEqual([]);
  // The stop ends A and drops B, which never reaches Perplexity; B, which waited, ends the run once.
  expect(events.filter((e) => /:(complete|error):/.test(e))).toEqual(['B:complete:']);
});

it('a reply waits for the running turn, then runs', async () => {
  const h: Record<string, any> = {};
  const client = {
    onTaskStart: (f: any) => { h.start = f; }, onTaskResume: (f: any) => { h.resume = f; },
    onTaskCancel: (f: any) => { h.cancel = f; }, onSessionStop: (f: any) => { h.stop = f; },
    onGetMessages: () => {}, sendEvent: () => {},
  };
  const runner = new PerplexityRunner(FAKE, () => {});
  wireDaemon(client as any, runner, new History(join(dir, 'h2')));
  const events: string[] = [];
  const handle = (tag: string, message: string) => {
    const x: any = { taskId: 'dev:perplexity:thread-y', sessionId: 'thread-y', message, projectPath: dir };
    for (const k of ['progress', 'output', 'complete', 'waitForUser', 'error']) x[k] = (...a: unknown[]) => events.push(`${tag}:${k}`);
    return x;
  };
  const a = h.resume(handle('A', 'long task'));
  for (let i = 0; i < 100 && !events.length; i++) await new Promise((r) => setTimeout(r, 20));
  const b = h.resume(handle('B', 'next'));
  await new Promise((r) => setTimeout(r, 200));
  runner.cancel('dev:perplexity:thread-y'); // ends A only; B was not dropped, so it starts
  await a;
  for (let i = 0; i < 100 && !events.includes('B:progress'); i++) await new Promise((r) => setTimeout(r, 20));
  expect(events).toContain('B:progress');
  runner.cancel('thread-y');
  await b;
  // A had a reply waiting, so only B, the last, ends the shared task.
  expect(events.filter((e) => /:(complete|error)$/.test(e))).toEqual(['B:complete']);
});
