import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { userFacingError } from './agent';
import { RpcRequestError } from './acp/connection';
import { detectAgents } from './detect';

// fx's -32600 refusal names the provider it was set up for. `fx login` alone signs in to
// Vercel AI Gateway, so it can't fix an fx whose saved provider is codex or grok.
// Messages are fx 0.0.18's own, from `fx acp` and `fx acp --provider <name>`.
describe('refuter: fx sign-in advice keeps the provider fx asked for', () => {
  const rpc = (message: string) => new RpcRequestError('initialize', { code: -32600, message });
  const cases: Array<{ name: string; message: string; want: string }> = [
    {
      name: 'codex provider',
      message: 'fx needs a Codex subscription login for this model. Run fx login codex.',
      want: 'fx needs a Codex subscription login for this model. Run fx login codex.',
    },
    {
      name: 'grok provider',
      message: 'fx needs a Grok subscription login for this model. Run fx login grok.',
      want: 'fx needs a Grok subscription login for this model. Run fx login grok.',
    },
    {
      name: 'gateway, the default',
      message: 'fx needs access to Vercel AI Gateway. Run fx login to sign in, fx login vercel --api-key to use an API key, or set AI_GATEWAY_API_KEY.',
      want: 'fx needs access to Vercel AI Gateway. Run fx login to sign in, fx login vercel --api-key to use an API key, or set AI_GATEWAY_API_KEY.',
    },
    {
      name: 'no model chosen is not a sign-in',
      message: 'no Codex model is selected; run `fx provider codex` to choose one, or set a model for this run with --model or FX_MODEL',
      want: 'no Codex model is selected; run `fx provider codex` to choose one, or set a model for this run with --model or FX_MODEL',
    },
  ];
  it.each(cases)('$name', ({ message, want }) => {
    expect((userFacingError(rpc(message), 'fx') as Error).message).toBe(want);
  });
});

// Homebrew's and npm's `fx` is the antonmedv JSON viewer. With it on PATH and no ACP agent,
// detection reports an ACP agent and install.sh picks `fx acp` without asking.
// Not fixed: like Homebrew's goose, a same-named binary is caught when `register` probes it.
describe('refuter: the fx JSON viewer is not detected as the fx agent', () => {
  it.failing('skips a non-agent fx on PATH', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refute-fx-'));
    const bin = path.join(dir, 'fx');
    fs.writeFileSync(bin, '#!/usr/bin/env node\n// fx – terminal JSON viewer (github.com/antonmedv/fx)\n', { mode: 0o755 });
    try {
      expect(detectAgents(dir).map((a) => a.name)).not.toContain('fx');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
