import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cancelTurn, runTurn } from './agent';

// The server sends every message for a session under one task id, and a
// follow-up can arrive while a turn is still running.
describe('turns queued on one session', () => {
  let dir: string;
  let log: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-queue-'));
    log = path.join(dir, 'log');
    const bin = path.join(dir, 'hermes');
    // Sleeps for the seconds given in the prompt, logging when it starts and ends.
    fs.writeFileSync(
      bin,
      `#!/bin/sh
s=$(cat)
echo "start $s" >> "$HERMES_QUEUE_LOG"
echo '{"type":"system","subtype":"init","session_id":"S1"}'
sleep "$s"
echo "end $s" >> "$HERMES_QUEUE_LOG"
echo '{"type":"result","session_id":"S1","exit_code":0,"text":"done '$s'"}'
`,
      { mode: 0o755 },
    );
    process.env.HERMES_BIN = bin;
    process.env.HERMES_QUEUE_LOG = log;
  });
  beforeEach(() => fs.writeFileSync(log, ''));
  afterAll(() => {
    delete process.env.HERMES_BIN;
    delete process.env.HERMES_QUEUE_LOG;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n');

  it('runs a follow-up only after the turn ahead of it ends', async () => {
    const id = 'dev:hermes:S1';
    const first = runTurn(id, '0.3', { resumeSessionId: 'S1', onProgress: () => {} });
    const second = runTurn(id, '0.1', { resumeSessionId: 'S1', onProgress: () => {} });
    await expect(first).resolves.toMatchObject({ result: 'done 0.3' });
    await expect(second).resolves.toMatchObject({ result: 'done 0.1' });
    expect(lines()).toEqual(['start 0.3', 'end 0.3', 'start 0.1', 'end 0.1']);
  });

  it('queues a follow-up under the resolved id behind the placeholder turn', async () => {
    let started!: () => void;
    const sawSession = new Promise<void>((r) => (started = r));
    const first = runTurn('dev:hermes:PENDING-1', '0.3', { onProgress: () => {}, onSessionId: () => started() });
    await sawSession;
    const second = runTurn('dev:hermes:S1', '0.1', { resumeSessionId: 'S1', onProgress: () => {} });
    await Promise.all([first, second]);
    expect(lines()).toEqual(['start 0.3', 'end 0.3', 'start 0.1', 'end 0.1']);
  });

  it('cancel after the first turn finishes still stops the second', async () => {
    const id = 'dev:hermes:S1';
    const first = runTurn(id, '0.2', { resumeSessionId: 'S1', onProgress: () => {} });
    const second = runTurn(id, '1.5', { resumeSessionId: 'S1', onProgress: () => {} });
    await first;
    cancelTurn(id); // user hits stop while the second turn is visibly running
    await expect(second).resolves.toBeNull();
  });

  it('cancel drops a queued turn before it starts', async () => {
    const id = 'dev:hermes:S1';
    const first = runTurn(id, '0.3', { resumeSessionId: 'S1', onProgress: () => {} });
    const second = runTurn(id, '0.1', { resumeSessionId: 'S1', onProgress: () => {} });
    cancelTurn(id);
    await expect(first).resolves.toBeNull();
    await expect(second).resolves.toBeNull();
    expect(lines()).not.toContain('start 0.1');
  });
});
