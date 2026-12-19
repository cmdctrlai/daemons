import { userFacingError, AUTH_REQUIRED } from './agent';
import { RpcRequestError } from './acp/connection';

// -32000 with plain "not signed in" wording must still become the sign-in message.
// The word-boundary regex misses inflected forms: authenticated, logged in, signed in.
describe('refuter r2: -32000 sign-in wordings that are not recognised', () => {
  const rpc = (message: string) => new RpcRequestError('session/new', { code: AUTH_REQUIRED, message });
  const signIn = "Devin isn't signed in on this computer – run `devin auth login` there, then try again.";
  it.each([
    'Not authenticated',
    'You are not logged in',
    'Not signed in',
    'Unauthenticated',
  ])('%s', (message) => {
    expect((userFacingError(rpc(message), 'devin') as Error).message).toBe(signIn);
  });
});
