import { userFacingError } from './agent';
import { RpcRequestError } from './acp/connection';

// Every message below is one fx's ACP server answers with -32600 (ErrorCode.invalid_request),
// copied from vercel-labs/fx source (src/acp/server.zig, src/core/auth/credentials.zig,
// src/core/config/config_runtime.zig, src/core/auth/auth_runtime.zig). -32600 is also fx's
// code for every other refusal, so the sign-in wording test is all that tells them apart.
const rpc = (method: string, message: string) => new RpcRequestError(method, { code: -32600, message });
const shown = (err: RpcRequestError) => (userFacingError(err, 'fx') as Error).message;

describe('refuter r2: fx -32600 refusals that are not a missing Vercel sign-in', () => {
  // config_runtime.sessionConnectionNotice: session/load after ~/.fx/settings.json changed.
  // "auth" matches the sign-in wording, so the user is told to sign in, which can't fix it.
  it('a custom connection that changed is left as fx says it', () => {
    const msg = "This session's custom connection changed in ~/.fx/settings.json after the session was saved: its protocol, base_url, or auth. Change it back, or start a new session.";
    expect(shown(rpc('session/load', msg))).toBe(msg);
  });

  // server.missingCredentialMessage(.configured): a custom provider with no key.
  // `fx login` signs in to Vercel AI Gateway, which a custom provider does not use.
  it('a custom provider without its key is not sent to `fx login`', () => {
    const msg = 'Configured provider authentication is unavailable';
    expect(shown(rpc('initialize', msg))).not.toContain('`fx login`');
  });

  // credentials.google_session_damaged_message: the provider is named mid-sentence, not at
  // the end, so the provider is dropped and the advice becomes the Vercel sign-in.
  it('a damaged Google sign-in keeps fx login google', () => {
    const msg = 'Your saved Google sign-in is damaged. Run fx login google to sign in again.';
    expect(shown(rpc('initialize', msg))).toContain('fx login google');
  });

  // auth_runtime.preparationFailureNotice(CredentialRefreshPersistenceUncertain): a storage
  // fault, reported as "isn't signed in".
  it('a credential that could not be saved is not reported as signed out', () => {
    const msg = 'Credential could not be saved. Check authentication storage before signing in again.';
    expect(shown(rpc('session/prompt', msg))).toBe(msg);
  });
});
