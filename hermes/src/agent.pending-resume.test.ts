import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTurn } from './agent';

// A follow-up sent more than 5s after a session was created, while Hermes has
// not yet reported the session id, arrives as task_resume with the native id
// still the placeholder (session_handlers.go: PENDING not resolved, conversation
// row older than 5s → HasMessages → SendTaskResume(..., "PENDING-x", ...)).
// start.ts passes task.sessionId straight through as resumeSessionId.
describe('task_resume under a PENDING session id', () => {
  let dir: string;
  let log: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-pending-resume-'));
    log = path.join(dir, 'log');
    const bin = path.join(dir, 'hermes');
    // Mirrors real Hermes: --resume of an unknown id fails with exit_code 1.
    fs.writeFileSync(
      bin,
      `#!/bin/sh
echo "$*" >> "$HERMES_PR_LOG"
sid=""
prev=""
for a in "$@"; do [ "$prev" = "--resume" ] && sid="$a"; prev="$a"; done
case "$sid" in PENDING-*)
  echo '{"type":"system","subtype":"init","session_id":"'$sid'"}'
  echo "Session not found: $sid"
  echo '{"type":"result","session_id":"'$sid'","exit_code":1,"text":"","error":"credentials or agent init failed"}'
  exit 1;;
esac
[ -z "$sid" ] && sid="NEW-1"
echo '{"type":"system","subtype":"init","session_id":"'$sid'"}'
sleep 0.3
echo '{"type":"result","session_id":"'$sid'","exit_code":0,"text":"ok"}'
`,
      { mode: 0o755 },
    );
    process.env.HERMES_BIN = bin;
    process.env.HERMES_PR_LOG = log;
    fs.writeFileSync(log, '');
  });
  afterAll(() => {
    delete process.env.HERMES_BIN;
    delete process.env.HERMES_PR_LOG;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("continues the first turn's Hermes session", async () => {
    const taskId = 'dev:hermes:PENDING-abc';
    const first = runTurn(taskId, 'Remember ZEBRA', { onProgress: () => {} });
    // onTaskResume: resumeSessionId = task.sessionId = the native placeholder.
    const second = runTurn(taskId, 'What was the codeword?', {
      resumeSessionId: 'PENDING-abc',
      onProgress: () => {},
    });
    await expect(first).resolves.toMatchObject({ sessionId: 'NEW-1' });
    await expect(second).resolves.toMatchObject({ sessionId: 'NEW-1' });
    expect(fs.readFileSync(log, 'utf8')).not.toContain('--resume PENDING-');
  });
});
