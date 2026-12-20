import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DaemonClient } from '@cmdctrl/daemon-sdk';
import { config } from '../context';
import { start } from './start';

// A follow-up sent mid-turn arrives under the same task id as the running turn
// and waits behind it. When the first turn completes, the SDK drops that task id
// from its running set, so the daemon must still report the queued turn as
// running – otherwise the server sees an idle device and a pending auto-update
// installs (and restarts the daemon) in the middle of the follow-up.
describe('a queued follow-up stays reported as running', () => {
  let dir: string;
  let log: string;
  let client: any;
  const sent: any[] = [];

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-running-'));
    log = path.join(dir, 'log');
    fs.writeFileSync(log, '');
    const bin = path.join(dir, 'hermes');
    fs.writeFileSync(
      bin,
      `#!/bin/sh
[ "$1" = "--version" ] && { echo "Hermes Agent v0.21.6"; exit 0; }
s=$(cat)
echo "start $s" >> "$HERMES_RT_LOG"
echo '{"type":"system","subtype":"init","session_id":"S1"}'
sleep "$s"
echo "end $s" >> "$HERMES_RT_LOG"
echo '{"type":"result","session_id":"S1","exit_code":0,"text":"done '$s'"}'
`,
      { mode: 0o755 },
    );
    process.env.HERMES_BIN = bin;
    process.env.HERMES_RT_LOG = log;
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
    delete process.env.HERMES_RT_LOG;
    delete process.env.HERMES_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 25));
    expect(cond()).toBe(true);
  };
  const events = (type: string) => sent.filter((m) => m.type === 'event' && m.event_type === type);

  it('reports the follow-up as running after the turn ahead completes', async () => {
    const first = client.handleMessage(JSON.stringify({ type: 'task_start', task_id: 'dev:hermes:S1', instruction: '0.5' }));
    await until(() => fs.readFileSync(log, 'utf8').includes('start 0.5'));
    const second = client.handleMessage(
      JSON.stringify({ type: 'task_resume', task_id: 'dev:hermes:S1', session_id: 'S1', message: '1.5' }),
    );
    await until(() => events('TASK_COMPLETE').length === 1);
    await until(() => fs.readFileSync(log, 'utf8').includes('start 1.5'));

    const lastStatus = sent.filter((m) => m.type === 'status').at(-1);
    const seen = { busy: client.maybeBusy(), running: lastStatus.running_tasks };
    await Promise.all([first, second]);
    expect(seen).toEqual({ busy: true, running: ['dev:hermes:S1'] });
  });
});
