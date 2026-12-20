import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildArgs,
  cancelTurn,
  describeToolTarget,
  existingSessionId,
  findTurn,
  runTurn,
  sessionIdFromStderr,
  stderrReason,
  TurnReader,
  verbForTool,
} from './agent';

describe('buildArgs', () => {
  const cases = [
    { name: 'new session', resume: undefined, want: ['chat', '--query-file', '-', '--format', 'stream-json', '--source', 'cli'] },
    {
      name: 'resume',
      resume: '20261008_1',
      want: ['chat', '--query-file', '-', '--format', 'stream-json', '--source', 'cli', '--resume', '20261008_1'],
    },
  ];
  it.each(cases)('$name', ({ resume, want }) => {
    expect(buildArgs(resume)).toEqual(want);
  });
});

const init = (id = 'S1') => JSON.stringify({ type: 'system', subtype: 'init', session_id: id });
const text = (t: string) => JSON.stringify({ type: 'text', text: t });
const tool = (name: string, input: Record<string, unknown>) => JSON.stringify({ type: 'tool_use', name, input });
const result = (fields: Record<string, unknown>) => JSON.stringify({ type: 'result', session_id: 'S1', exit_code: 0, ...fields });

describe('TurnReader', () => {
  const cases: Array<{
    name: string;
    lines: string[];
    exit?: number;
    stderr?: string;
    want?: { sessionId: string; result: string };
    error?: string;
    progress?: string[];
  }> = [
    {
      name: 'final text wins over deltas',
      lines: [init(), text('Hel'), text('lo'), result({ text: 'Hello!' })],
      want: { sessionId: 'S1', result: 'Hello!' },
      progress: ['Thinking:', 'Writing:'],
    },
    {
      name: 'deltas when the result carries no text',
      lines: [init(), text(' Hi '), result({})],
      want: { sessionId: 'S1', result: 'Hi' },
    },
    {
      name: 'empty reply is labelled',
      lines: [init(), result({ text: '' })],
      want: { sessionId: 'S1', result: '(Hermes produced no reply)' },
    },
    {
      name: 'tool use between writing segments',
      lines: [init(), text('a'), tool('terminal', { command: 'ls -la\nrm x' }), text('b'), result({ text: 'ab' })],
      want: { sessionId: 'S1', result: 'ab' },
      progress: ['Thinking:', 'Writing:', 'Running:ls -la', 'Writing:'],
    },
    {
      name: 'non-JSON and blank lines are skipped',
      lines: ['warning: something', '', init(), result({ text: 'ok' })],
      want: { sessionId: 'S1', result: 'ok' },
    },
    {
      name: 'session id from stderr when stdout never said',
      lines: [JSON.stringify({ type: 'result', exit_code: 0, text: 'ok' })],
      stderr: '\nsession_id: S9\n',
      want: { sessionId: 'S9', result: 'ok' },
    },
    {
      name: 'stderr explains a failure',
      lines: [init(), result({ exit_code: 1, error: 'generic' })],
      exit: 1,
      stderr: '\x1b[31mProvider auth failed\x1b[0m\nsession_id: S1\n',
      error: 'Provider auth failed',
    },
    {
      name: 'result error when stderr is silent',
      lines: [init(), result({ exit_code: 1, error: 'model not found' })],
      exit: 1,
      error: 'model not found',
    },
    {
      name: 'exit code when nothing else explains it',
      lines: [],
      exit: 2,
      error: 'hermes exited with code 2',
    },
    {
      name: 'clean exit without a result record is a failure',
      lines: [init()],
      error: 'hermes exited with code 0',
    },
    {
      name: 'success without any session id',
      lines: [JSON.stringify({ type: 'result', exit_code: 0, text: 'ok' })],
      error: 'hermes did not report a session id',
    },
  ];

  it.each(cases)('$name', ({ lines, exit = 0, stderr = '', want, error, progress }) => {
    const seen: string[] = [];
    const ids: string[] = [];
    const reader = new TurnReader((a, t) => seen.push(`${a}:${t}`), (id) => ids.push(id));
    lines.forEach((l) => reader.line(l));
    if (error) {
      expect(() => reader.finish(exit, stderr)).toThrow(error);
    } else {
      expect(reader.finish(exit, stderr)).toEqual(want);
    }
    if (progress) expect(seen).toEqual(progress);
    expect(ids.length).toBeLessThanOrEqual(1);
  });
});

describe('stderr helpers', () => {
  it.each([
    { stderr: 'a\nsession_id: X\n', id: 'X' },
    { stderr: 'nothing here', id: undefined },
  ])('sessionIdFromStderr($stderr)', ({ stderr, id }) => {
    expect(sessionIdFromStderr(stderr)).toBe(id);
  });

  it.each([
    { name: 'keeps the last five lines', stderr: '1\n2\n3\n4\n5\n6\n7', want: '3\n4\n5\n6\n7' },
    { name: 'strips colour and the session line', stderr: '\x1b[1mbad\x1b[0m\n  \nsession_id: X', want: 'bad' },
    { name: 'empty', stderr: '', want: '' },
    {
      name: 'drops dependency-install progress',
      stderr: [
        'Model unreachable: connection refused',
        "hermes: preparing dependencies for this data root (the checkout's updates belong to /x)...",
        'Preparing the isolated Hermes runtime…',
        '  → Installing Python dependencies…',
        '  ✓ Installing Python dependencies',
        '  → Installing Python dependencies…',
        '  ✓ Installing Python dependencies',
        'session_id: X',
      ].join('\n'),
      want: 'Model unreachable: connection refused',
    },
    { name: 'keeps a failed install step', stderr: '  ✗ Installing Python dependencies\nno solution found', want: '✗ Installing Python dependencies\nno solution found' },
  ])('stderrReason: $name', ({ stderr, want }) => {
    expect(stderrReason(stderr)).toBe(want);
  });
});

describe('existingSessionId', () => {
  it.each([
    { name: 'placeholder', taskId: 'dev:hermes:PENDING-abc', want: undefined },
    { name: 'real session', taskId: 'dev:hermes:20261008_223732_fa065f', want: '20261008_223732_fa065f' },
    { name: 'colon inside the native id', taskId: 'dev:hermes:a:b', want: 'a:b' },
    { name: 'no native part', taskId: 'dev:hermes', want: undefined },
    { name: 'bare id', taskId: 'task-1', want: undefined },
  ])('$name', ({ taskId, want }) => {
    expect(existingSessionId(taskId)).toBe(want);
  });
});

describe('verbForTool', () => {
  it.each([
    ['terminal', 'Running'], ['execute_code', 'Running'], ['process_manage', 'Running'],
    ['read_file', 'Reading'], ['write_file', 'Writing'], ['patch', 'Editing'],
    ['search_files', 'Searching'], ['session_search', 'Searching'],
    ['web_search', 'Browsing'], ['browser_click', 'Browsing'],
    ['delegate_task', 'Delegating'], ['memory', 'Using'],
  ])('%s → %s', (name, verb) => {
    expect(verbForTool(name)).toBe(verb);
  });
});

describe('describeToolTarget', () => {
  it.each([
    { name: 'undefined input', input: undefined, want: '' },
    { name: 'first known key', input: { path: '/a', command: 'ls' }, want: 'ls' },
    { name: 'first line only', input: { code: 'x = 1\ny = 2' }, want: 'x = 1' },
    { name: 'capped at 80', input: { query: 'q'.repeat(100) }, want: 'q'.repeat(80) },
    { name: 'non-string ignored', input: { path: 3, url: 'https://x' }, want: 'https://x' },
    { name: 'unknown keys', input: { foo: 'bar' }, want: '' },
  ])('$name', ({ input, want }) => {
    expect(describeToolTarget(input as Record<string, unknown> | undefined)).toBe(want);
  });
});

describe('runTurn', () => {
  let dir: string;

  /** A stand-in `hermes` that echoes its argv and cwd, or misbehaves on request. */
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-hermes-'));
    const bin = path.join(dir, 'hermes');
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node
const mode = process.env.FAKE_MODE;
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const resume = process.argv.indexOf('--resume');
const id = resume > 0 ? process.argv[resume + 1] : 'NEW1';
if (mode === 'fail') { process.stderr.write('No provider configured\\n'); process.exit(1); }
say({ type: 'system', subtype: 'init', session_id: id });
if (mode === 'hang') { setInterval(() => {}, 1000); return; }
say({ type: 'tool_use', name: 'read_file', input: { path: 'README.md' } });
say({ type: 'result', session_id: id, exit_code: 0, text: JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) });
`,
      { mode: 0o755 },
    );
    process.env.HERMES_BIN = bin;
  });

  afterAll(() => {
    delete process.env.HERMES_BIN;
    delete process.env.FAKE_MODE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  afterEach(() => delete process.env.FAKE_MODE);

  it('runs a new turn in the project directory and reports the session', async () => {
    const ids: string[] = [];
    const progress: string[] = [];
    const turn = await runTurn('t1', 'hi', {
      projectPath: dir,
      onProgress: (a, t) => progress.push(`${a}:${t}`),
      onSessionId: (id) => ids.push(id),
    });
    const echoed = JSON.parse(turn!.result);
    expect(turn!.sessionId).toBe('NEW1');
    expect(ids).toEqual(['NEW1']);
    expect(progress).toEqual(['Thinking:', 'Reading:README.md']);
    expect(echoed.args).toEqual(buildArgs());
    expect(fs.realpathSync(echoed.cwd)).toBe(fs.realpathSync(dir));
  });

  it('resumes and falls back to home for a missing project', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const turn = await runTurn('t2', 'again', { projectPath: '/no/such/dir', resumeSessionId: 'OLD', onProgress: () => {} });
    warn.mockRestore();
    const echoed = JSON.parse(turn!.result);
    expect(turn!.sessionId).toBe('OLD');
    expect(echoed.args).toEqual(buildArgs('OLD'));
    expect(fs.realpathSync(echoed.cwd)).toBe(fs.realpathSync(os.homedir()));
  });

  it('rejects with Hermes’s own explanation', async () => {
    process.env.FAKE_MODE = 'fail';
    await expect(runTurn('t3', 'hi', { onProgress: () => {} })).rejects.toThrow('No provider configured');
  });

  it('rejects when the binary is missing', async () => {
    const saved = process.env.HERMES_BIN;
    process.env.HERMES_BIN = path.join(dir, 'missing');
    await expect(runTurn('t4', 'hi', { onProgress: () => {} })).rejects.toThrow(/ENOENT/);
    process.env.HERMES_BIN = saved;
    expect(findTurn('t4')).toBeUndefined();
  });

  const cancelCases = [
    { name: 'by the task id it started under', cancelId: () => 'dev:hermes:PENDING-1', taskId: 'dev:hermes:PENDING-1' },
    { name: 'by the canonical id once Hermes named the session', cancelId: () => 'dev:hermes:NEW1', taskId: 'dev:hermes:PENDING-2' },
  ];
  it.each(cancelCases)('cancels $name and resolves null', async ({ cancelId, taskId }) => {
    process.env.FAKE_MODE = 'hang';
    let started!: () => void;
    const sawSession = new Promise<void>((r) => (started = r));
    const turn = runTurn(taskId, 'hi', { onProgress: () => {}, onSessionId: () => started() });
    await sawSession;
    expect(findTurn(cancelId())).toBe(taskId);
    cancelTurn(cancelId());
    await expect(turn).resolves.toBeNull();
    expect(findTurn(taskId)).toBeUndefined();
  });

  it('ignores a cancel for an unknown task', () => {
    expect(() => cancelTurn('dev:hermes:nobody')).not.toThrow();
  });
});
