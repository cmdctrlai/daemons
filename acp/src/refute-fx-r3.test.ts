import { userFacingError, AUTH_REQUIRED } from './agent';
import { RpcRequestError } from './acp/connection';

// The provider word fx appends (`fx login codex`) is now captured for every agent with a
// login command, so any word after Devin's or Grok's command becomes part of the advice.
// The messages are illustrative: neither agent's recorded refusal names its command today.
describe('refuter r3: a word after a non-fx login command is not a provider', () => {
  const shown = (message: string, bin: string) =>
    (userFacingError(new RpcRequestError('session/new', { code: AUTH_REQUIRED, message }), bin) as Error).message;
  it.each([
    ['grok', 'Not logged in. Run grok login in a terminal.', 'Not logged in. Run grok login in a terminal.'],
    ['devin', 'Not authenticated: run devin auth login with your Windsurf account.', 'devin auth login with your Windsurf account.'],
  ])('%s: %s', (bin, message, want) => {
    expect(shown(message, bin)).toContain(want);
  });
});
