import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runWatchedTurn } from './start';

// The server can only watch a session once report_sessions has given it a
// file path, which may come after a short turn has ended – so the daemon
// watches its own turns, or their completion is never announced.
describe('runWatchedTurn', () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-watch-'));
    const bin = path.join(dir, 'hermes');
    fs.writeFileSync(
      bin,
      `#!/bin/sh
sid="NEW-1"
prev=""
for a in "$@"; do [ "$prev" = "--resume" ] && sid="$a"; prev="$a"; done
echo '{"type":"system","subtype":"init","session_id":"'$sid'"}'
[ "$sid" = "FAIL" ] && exit 1
echo '{"type":"result","session_id":"'$sid'","exit_code":0,"text":"ok"}'
`,
      { mode: 0o755 },
    );
    process.env.HERMES_BIN = bin;
  });
  afterAll(() => {
    delete process.env.HERMES_BIN;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cases = [
    { name: 'a new session', taskId: 'dev:hermes:PENDING-a', resume: undefined, want: [['begin', 'NEW-1'], ['end', 'NEW-1', true]] },
    { name: 'a resumed session', taskId: 'dev:hermes:S-1', resume: 'S-1', want: [['begin', 'S-1'], ['end', 'S-1', true]] },
  ];

  it.each(cases)('watches $name for the length of the turn', async ({ taskId, resume, want }) => {
    const calls: unknown[][] = [];
    const watcher = {
      beginTurn: (id: string) => calls.push(['begin', id]),
      endTurn: (id: string, completed: boolean) => calls.push(['end', id, completed]),
    };
    const ids: string[] = [];
    await runWatchedTurn(watcher, taskId, 'hi', {
      resumeSessionId: resume,
      onProgress: () => {},
      onSessionId: (id) => ids.push(id),
    }, (result) => calls.push(['complete', result]));
    expect(calls).toEqual([want[0], ['complete', 'ok'], want[1]]);
    expect(ids).toEqual([want[0][1]]);
  });

  it('releases the watch on a failed turn without announcing it', async () => {
    const calls: unknown[][] = [];
    const watcher = {
      beginTurn: (id: string) => calls.push(['begin', id]),
      endTurn: (id: string, completed: boolean) => calls.push(['end', id, completed]),
    };
    await expect(runWatchedTurn(watcher, 'dev:hermes:FAIL', 'hi', { resumeSessionId: 'FAIL', onProgress: () => {} }, () => calls.push(['complete']))).rejects.toThrow();
    expect(calls).toEqual([['begin', 'FAIL'], ['end', 'FAIL', false]]);
  });
});
