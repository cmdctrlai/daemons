import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DaemonClient } from '@cmdctrl/daemon-sdk';
import { config } from '../context';
import { start } from './start';

// After a first turn that failed before Hermes started, each reply arrives as
// task_resume. The first names a new Hermes session; the server then resumes
// under that id, and the daemon must continue it rather than fork another.
describe('replies after a failed first turn stay in one Hermes session', () => {
  let dir: string;
  let log: string;
  let client: any;
  const sent: any[] = [];

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-resume-followup-'));
    log = path.join(dir, 'log');
    fs.writeFileSync(log, '');
    const bin = path.join(dir, 'hermes');
    // Each run without --resume creates a new session: N1, N2, ...
    fs.writeFileSync(
      bin,
      `#!/bin/sh
[ "$1" = "--version" ] && { echo "Hermes Agent v0.21.6"; exit 0; }
cat > /dev/null
sid=""
prev=""
for a in "$@"; do [ "$prev" = "--resume" ] && sid="$a"; prev="$a"; done
echo "args $*" >> "$HERMES_RF_LOG"
[ -z "$sid" ] && sid="N$(grep -c '^args' "$HERMES_RF_LOG")"
echo '{"type":"system","subtype":"init","session_id":"'$sid'"}'
echo '{"type":"result","session_id":"'$sid'","exit_code":0,"text":"ok"}'
`,
      { mode: 0o755 },
    );
    process.env.HERMES_BIN = bin;
    process.env.HERMES_RF_LOG = log;
    process.env.HERMES_HOME = dir;

    jest.spyOn(config, 'isRegistered').mockReturnValue(true);
    jest.spyOn(config, 'isDaemonRunning').mockReturnValue(false);
    jest.spyOn(config, 'readConfig').mockReturnValue({ serverUrl: 'http://127.0.0.1:1', deviceId: 'dev', deviceName: 'test' } as any);
    jest.spyOn(config, 'readCredentials').mockReturnValue({ refreshToken: 'x' } as any);
    jest.spyOn(config, 'writePidFile').mockImplementation(() => {});
    jest.spyOn(config, 'deletePidFile').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(DaemonClient.prototype, 'connect').mockImplementation(async function (this: any) {
      client = this;
    });
    jest.spyOn(DaemonClient.prototype as any, 'send').mockImplementation((m: any) => {
      sent.push(m);
    });
    await start();
  });

  afterAll(() => {
    jest.restoreAllMocks();
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
    delete process.env.HERMES_BIN;
    delete process.env.HERMES_RF_LOG;
    delete process.env.HERMES_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const events = (type: string) => sent.filter((m) => m.type === 'event' && m.event_type === type);
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 25));
  };
  const resume = async (sessionId: string, message: string) => {
    const done = events('TASK_COMPLETE').length + 1;
    await client.handleMessage(
      JSON.stringify({ type: 'task_resume', task_id: `dev:hermes:${sessionId}`, session_id: sessionId, message }),
    );
    await until(() => events('TASK_COMPLETE').length === done);
  };

  it('the second reply resumes the session the first one started', async () => {
    await resume('PENDING-aaaa', 'first reply');
    const started = events('SESSION_STARTED').map((e) => e.session_id);
    expect(started).toEqual(['N1']);

    // The server migrated the row on SESSION_STARTED, so the next reply carries N1.
    await resume(started[0], 'second reply');

    expect(events('TASK_COMPLETE')).toHaveLength(2);
    expect(events('SESSION_STARTED')).toHaveLength(1);
    const runs = fs.readFileSync(log, 'utf8').trim().split('\n');
    expect(runs).toHaveLength(2);
    expect(runs[1]).toContain('--resume N1');
  });
});
