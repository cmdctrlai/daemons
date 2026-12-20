import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cancelTurn, runTurn } from './agent';

describe('cancel by the resolved id', () => {
  let dir: string;
  let log: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-cancel-'));
    log = path.join(dir, 'log');
    const bin = path.join(dir, 'hermes');
    fs.writeFileSync(
      bin,
      `#!/bin/sh
s=$(cat)
echo "start $s" >> "$HERMES_CANCEL_LOG"
echo '{"type":"system","subtype":"init","session_id":"S1"}'
sleep "$s"
echo '{"type":"result","session_id":"S1","exit_code":0,"text":"done '$s'"}'
`,
      { mode: 0o755 },
    );
    process.env.HERMES_BIN = bin;
    process.env.HERMES_CANCEL_LOG = log;
    fs.writeFileSync(log, '');
  });
  afterAll(() => {
    delete process.env.HERMES_BIN;
    delete process.env.HERMES_CANCEL_LOG;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('drops a follow-up queued under the placeholder id', async () => {
    let seen!: () => void;
    const sawSession = new Promise<void>((r) => (seen = r));
    const pending = 'dev:hermes:PENDING-1';
    const first = runTurn(pending, '0.5', { onProgress: () => {}, onSessionId: () => seen() });
    const second = runTurn(pending, '0.2', { onProgress: () => {} });
    await sawSession;
    // After SESSION_STARTED the server only knows the session by its real id.
    cancelTurn('dev:hermes:S1');
    await expect(first).resolves.toBeNull();
    await expect(second).resolves.toBeNull();
    expect(fs.readFileSync(log, 'utf8')).not.toContain('start 0.2');
  });
});
