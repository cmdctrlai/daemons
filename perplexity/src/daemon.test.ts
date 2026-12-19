import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { expandPath, folderProblem, wireDaemon } from './daemon';
import { History } from './history';
import { PerplexityRunner } from './runner';

const FAKE = join(__dirname, 'testing', 'fake-perplexity.js');

interface Calls { kind: string; args: unknown[] }

function harness(bin = FAKE) {
  const handlers: Record<string, (...a: any[]) => any> = {};
  const client = {
    onTaskStart: (h: any) => { handlers.start = h; },
    onTaskResume: (h: any) => { handlers.resume = h; },
    onTaskCancel: (h: any) => { handlers.cancel = h; },
    onSessionStop: (h: any) => { handlers.stop = h; },
    onGetMessages: (h: any) => { handlers.messages = h; },
    sendEvent: (...args: unknown[]) => sent.push(args),
  };
  const sent: unknown[][] = [];
  // Jest's process.env doesn't reach child processes, so a wrapper script carries the log path.
  const dir = mkdtempSync(join(tmpdir(), 'pplx-log-'));
  const log = join(dir, 'calls.jsonl');
  const wrapper = join(dir, 'perplexity');
  writeFileSync(wrapper, `#!/bin/sh\nFAKE_PPLX_LOG='${log}' exec '${bin}' "$@"\n`, { mode: 0o755 });
  const history = new History(mkdtempSync(join(tmpdir(), 'pplx-hist-')));
  wireDaemon(client as any, new PerplexityRunner(bin === FAKE ? wrapper : bin, () => {}), history);
  const calls: Calls[] = [];
  const handle = (extra: Record<string, unknown>) => {
    const h: any = { taskId: 'dev:perplexity:PENDING-1', ...extra };
    for (const k of ['sessionStarted', 'progress', 'output', 'complete', 'waitForUser', 'error']) {
      h[k] = (...args: unknown[]) => calls.push({ kind: k, args });
    }
    return h;
  };
  const invocations = () => existsSync(log)
    ? readFileSync(log, 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
    : [];
  return { handlers, history, calls, handle, invocations, sent };
}

/** Polls until `ok` holds, failing after 5s so a broken run can't hang the suite. */
async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 250 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
  if (!ok()) throw new Error('timed out waiting');
}

const project = () => mkdtempSync(join(tmpdir(), 'pplx-proj-'));
const kinds = (calls: Calls[]) => calls.map((c) => c.kind);

describe('folderProblem', () => {
  const dir = project();
  it.each([
    ['nonexistent', '/no/such/dir', 'not found'],
    ['home', homedir(), 'home or root'],
    ['root', '/', 'home or root'],
    ['a project folder', dir, null],
  ])('%s', (_n, p, want) => {
    const got = folderProblem(p as string);
    if (want === null) expect(got).toBeNull();
    else expect(got).toContain(want);
  });
});

describe('expandPath', () => {
  it.each([
    ['~', homedir()],
    ['~/src/app', join(homedir(), 'src/app')],
    ['~other/x', join(process.cwd(), '~other/x')],
    ['/abs/./p/', '/abs/p'],
  ])('%s', (p, want) => expect(expandPath(p)).toBe(want));
});

describe('wireDaemon', () => {
  it('starts a session in the project folder and records the turn', async () => {
    const h = harness();
    const cwd = project();
    await h.handlers.start(h.handle({ instruction: '--looks-like-a-flag hello', projectPath: cwd }));

    expect(kinds(h.calls)).toEqual(['sessionStarted', 'progress', 'output', 'complete']);
    const thread = h.calls[0].args[0] as string;
    expect(h.calls[3].args[0]).toBe('echo: --looks-like-a-flag hello');

    const [inv] = h.invocations();
    expect(inv.argv).toEqual(['computer', 'exec', '--json', '--on-interaction', 'deny', '-C', cwd, '-']);
    expect(inv.prompt).toBe('--looks-like-a-flag hello');

    const page = h.handlers.messages({ sessionId: thread, limit: 10 });
    expect(page.messages.map((m: any) => [m.role, m.content])).toEqual([
      ['USER', '--looks-like-a-flag hello'],
      ['AGENT', 'echo: --looks-like-a-flag hello'],
    ]);
  });

  it('refuses a folder that is not on this device without running Perplexity', async () => {
    const h = harness();
    await h.handlers.start(h.handle({ instruction: 'hi', projectPath: '/no/such/dir' }));
    expect(kinds(h.calls)).toEqual(['error']);
    expect(h.invocations()).toEqual([]);
  });

  it.each([undefined, '', '   '])('runs in Perplexity Cloud with no project folder (%p)', async (projectPath) => {
    const h = harness();
    await h.handlers.start(h.handle({ instruction: 'hi', projectPath }));
    expect(kinds(h.calls)).toEqual(['sessionStarted', 'progress', 'output', 'complete']);
    expect(h.invocations()[0].argv).toEqual(['computer', 'exec', '--json', '--on-interaction', 'deny', '--device', 'cloud', '-']);
  });

  it('resumes the thread and appends to its history', async () => {
    const h = harness();
    h.history.append('th-9', 'USER', 'first');
    await h.handlers.resume(h.handle({ sessionId: 'th-9', message: 'again', projectPath: project() }));
    expect(kinds(h.calls)).toEqual(['progress', 'output', 'complete']);
    expect(h.invocations()[0].argv).toEqual(['computer', 'exec', '--json', '--on-interaction', 'deny', '--resume', 'th-9', '-']);
    expect(h.history.read('th-9').map((m) => m.content)).toEqual(['first', 'again', 'echo: again']);
  });

  it('turns a question into a wait for the user', async () => {
    const h = harness();
    await h.handlers.start(h.handle({ instruction: 'ASK me', projectPath: project() }));
    const wait = h.calls.find((c) => c.kind === 'waitForUser')!;
    expect(wait.args).toEqual(['Which branch should I use?', 'Which branch should I use?', [{ label: 'main' }, { label: 'dev' }]]);
    expect(kinds(h.calls)).not.toContain('error');
  });

  it('names the sign-in fix when the CLI is signed out', async () => {
    const h = harness();
    await h.handlers.start(h.handle({ instruction: 'SIGNIN', projectPath: project() }));
    expect(kinds(h.calls)).toEqual(['error']);
    expect(h.calls[0].args[0]).toContain('perplexity login');
  });

  it('says how to install when the CLI is missing', async () => {
    const h = harness('/no/such/perplexity');
    await h.handlers.start(h.handle({ instruction: 'hi', projectPath: project() }));
    expect(kinds(h.calls)).toEqual(['error']);
    expect(h.calls[0].args[0]).toContain('releases.perplexity.ai/install.sh');
  });

  it('stops by the session id once the thread is known, ending with a completion', async () => {
    const h = harness();
    const run = h.handlers.start(h.handle({ instruction: 'SLOW', projectPath: project() }));
    await until(() => h.calls.some((c) => c.kind === 'output'));
    const thread = h.calls[0].args[0] as string;
    h.handlers.stop({ taskId: `dev:perplexity:${thread}`, sessionId: thread });
    await run;
    // The CLI confirmed the stop (turn.cancelled), so there is no separate session stop.
    expect(kinds(h.calls)).toEqual(['sessionStarted', 'progress', 'output', 'complete']);
    expect(h.calls[3].args).toEqual(['']);
    expect(h.sent).toEqual([]);
    expect(h.invocations().map((i) => i.argv[1])).toEqual(['exec']);
  });

  it('asks the server to stop the session when the CLI exits without confirming', async () => {
    const h = harness();
    const run = h.handlers.start(h.handle({ instruction: 'STUBBORN', projectPath: project() }));
    await until(() => h.calls.some((c) => c.kind === 'output'));
    const thread = h.calls[0].args[0] as string;
    h.handlers.stop({ taskId: 'dev:perplexity:PENDING-1', sessionId: '' });
    await run;
    await until(() => h.invocations().length >= 2);
    expect(h.invocations()[1].argv).toEqual(['computer', 'session', 'stop', thread, '-y', '--json']);
    expect(kinds(h.calls)).toEqual(['sessionStarted', 'progress', 'output', 'complete']);
  });

  it('a stop with nothing running asks Perplexity to stop the session and ends the task', async () => {
    const h = harness();
    h.handlers.stop({ taskId: 'dev:perplexity:th-1', sessionId: 'th-1' });
    await until(() => h.sent.length > 0);
    expect(h.invocations()[0].argv).toEqual(['computer', 'session', 'stop', 'th-1', '-y', '--json']);
    expect(h.sent).toEqual([['dev:perplexity:th-1', 'TASK_COMPLETE', { result: '' }]]);
  });

  it('task_cancel still stops a running turn', async () => {
    const h = harness();
    const run = h.handlers.start(h.handle({ instruction: 'SLOW', projectPath: project() }));
    await until(() => h.calls.some((c) => c.kind === 'output'));
    h.handlers.cancel('dev:perplexity:PENDING-1');
    await run;
    expect(kinds(h.calls)).toEqual(['sessionStarted', 'progress', 'output', 'complete']);
  });

  it('attaches images and removes them afterwards', async () => {
    const h = harness();
    const png = 'data:image/png;base64,' + Buffer.from('fake').toString('base64');
    await h.handlers.start(h.handle({ instruction: 'look', projectPath: project(), images: [png] }));
    const argv: string[] = h.invocations()[0].argv;
    const file = argv[argv.indexOf('--attach') + 1];
    expect(file).toMatch(/image-1\.png$/);
    expect(existsSync(file)).toBe(false);
  });
});
