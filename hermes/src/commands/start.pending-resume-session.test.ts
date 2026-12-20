import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DaemonClient } from '@cmdctrl/daemon-sdk';
import { config } from '../context';
import { start } from './start';

// A first turn that fails before Hermes starts (binary missing, init error) leaves
// the server row on its PENDING placeholder. The user's reply then arrives as a
// task_resume under that placeholder. Hermes starts a fresh session for it, and the
// daemon must report that session – otherwise the server never learns the real id,
// the reply's messages never show, and every later reply forks yet another session.
describe('a resume under a placeholder reports the session it starts', () => {
  let dir: string;
  let client: any;
  const sent: any[] = [];

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-pending-resume-'));
    const bin = path.join(dir, 'hermes');
    fs.writeFileSync(
      bin,
      `#!/bin/sh
[ "$1" = "--version" ] && { echo "Hermes Agent v0.21.6"; exit 0; }
cat > /dev/null
echo '{"type":"system","subtype":"init","session_id":"S9"}'
echo '{"type":"result","session_id":"S9","exit_code":0,"text":"hello"}'
`,
      { mode: 0o755 },
    );
    process.env.HERMES_BIN = bin;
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
    delete process.env.HERMES_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const events = (type: string) => sent.filter((m) => m.type === 'event' && m.event_type === type);

  it('sends SESSION_STARTED for the new Hermes session', async () => {
    const taskId = 'dev:hermes:PENDING-11111111-2222-3333-4444-555555555555';
    await client.handleMessage(
      JSON.stringify({
        type: 'task_resume',
        task_id: taskId,
        session_id: 'PENDING-11111111-2222-3333-4444-555555555555',
        message: 'hi',
      }),
    );
    for (let i = 0; i < 200 && events('TASK_COMPLETE').length === 0; i++) await new Promise((r) => setTimeout(r, 25));
    expect(events('TASK_COMPLETE')).toHaveLength(1);
    expect(events('SESSION_STARTED')).toEqual([
      expect.objectContaining({ task_id: taskId, session_id: 'S9' }),
    ]);
  });
});
