import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { existingSessionId, runTurn } from './agent';

// A follow-up sent within the server's 5s "new session" window arrives as a
// second task_start under the same PENDING task id. start.ts computes
// resumeSessionId = existingSessionId(task.taskId) (undefined for PENDING) and
// passes it to runTurn, so the follow-up must still continue the Hermes
// session the first turn created rather than start a new one.
describe('follow-up task_start under a PENDING id', () => {
  let dir: string;
  let log: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-pending-'));
    log = path.join(dir, 'log');
    const bin = path.join(dir, 'hermes');
    // Records argv; a fresh session gets id NEW-<n>, a resume keeps its id.
    fs.writeFileSync(
      bin,
      `#!/bin/sh
echo "$*" >> "$HERMES_PENDING_LOG"
sid=""
prev=""
for a in "$@"; do [ "$prev" = "--resume" ] && sid="$a"; prev="$a"; done
[ -z "$sid" ] && sid="NEW-$(wc -l < "$HERMES_PENDING_LOG" | tr -d ' ')"
echo '{"type":"system","subtype":"init","session_id":"'$sid'"}'
sleep 0.3
echo '{"type":"result","session_id":"'$sid'","exit_code":0,"text":"ok"}'
`,
      { mode: 0o755 },
    );
    process.env.HERMES_BIN = bin;
    process.env.HERMES_PENDING_LOG = log;
    fs.writeFileSync(log, '');
  });
  afterAll(() => {
    delete process.env.HERMES_BIN;
    delete process.env.HERMES_PENDING_LOG;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('continues the first turn\'s Hermes session', async () => {
    const taskId = 'dev:hermes:PENDING-abc';
    const opts = () => ({ resumeSessionId: existingSessionId(taskId), onProgress: () => {} });
    const first = runTurn(taskId, 'Remember ZEBRA', opts());
    const second = runTurn(taskId, 'What was the codeword?', opts());
    const a = await first;
    const b = await second;
    expect(a?.sessionId).toBe('NEW-1');
    expect(b?.sessionId).toBe('NEW-1');
  });
});
