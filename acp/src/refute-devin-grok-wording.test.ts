import { userFacingError, AUTH_REQUIRED } from './agent';
import { RpcRequestError } from './acp/connection';

// -32000 is also JSON-RPC's generic server error; the sign-in rewrite is gated on wording.
// These are not about signing in, so they must reach the user unchanged.
describe('refuter: -32000 errors that are not about signing in pass through', () => {
  const rpc = (message: string, data?: unknown) => new RpcRequestError('session/prompt', { code: AUTH_REQUIRED, message, data });
  const cases: Array<{ name: string; err: RpcRequestError; want: string }> = [
    { name: 'a file path under src/auth in the detail', err: rpc('Tool failed', 'ENOENT: /home/me/app/src/auth/session.ts'), want: 'Tool failed: ENOENT: /home/me/app/src/auth/session.ts' },
    { name: '"catalog index" contains "log in"', err: rpc('Model catalog index is corrupt'), want: 'Model catalog index is corrupt' },
    { name: '"author" contains "auth"', err: rpc('Could not read the commit author'), want: 'Could not read the commit author' },
    { name: '"changelog in" contains "log in"', err: rpc('No changelog in this repository'), want: 'No changelog in this repository' },
  ];
  it.each(cases)('$name', ({ err, want }) => {
    expect((userFacingError(err, 'devin') as Error).message).toBe(want);
  });
});
