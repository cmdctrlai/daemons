import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTurn } from './agent';

describe('prompt delivery', () => {
  let dir: string;
  let got: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-prompt-'));
    got = path.join(dir, 'got');
    const bin = path.join(dir, 'hermes');
    // Saves the prompt it reads from stdin.
    fs.writeFileSync(
      bin,
      `#!/bin/sh
cat > "$HERMES_PROMPT_OUT"
echo '{"type":"system","subtype":"init","session_id":"S1"}'
echo '{"type":"result","session_id":"S1","exit_code":0,"text":"ok"}'
`,
      { mode: 0o755 },
    );
    process.env.HERMES_BIN = bin;
    process.env.HERMES_PROMPT_OUT = got;
  });
  afterAll(() => {
    delete process.env.HERMES_BIN;
    delete process.env.HERMES_PROMPT_OUT;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cases = [
    { name: 'plain', prompt: 'hello' },
    { name: 'starts with a dash', prompt: '--help me' },
    { name: 'shell metacharacters', prompt: `"quoted" $(rm -rf x) \`tick\` 'single'` },
    { name: 'unicode and newlines', prompt: 'line 1\nlíne 2 – ✓\n' },
    { name: 'larger than argv allows', prompt: 'log line\n'.repeat(125_000) },
  ];

  it.each(cases)('$name arrives verbatim', async ({ prompt }) => {
    await expect(runTurn('dev:hermes:PENDING-p', prompt, { onProgress: () => {} })).resolves.toMatchObject({ result: 'ok' });
    expect(fs.readFileSync(got, 'utf8')).toBe(prompt);
  });
});
