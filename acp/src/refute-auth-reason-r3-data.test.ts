import { RpcRequestError } from './acp/connection';
import { AUTH_REQUIRED, userFacingError } from './agent';

// CodeBuddy Code 2.188.1 (dist/codebuddy-headless.js) maps every HTTP 401/403 – checked
// BEFORE its quota branch – to RequestError.authRequired({...data, details: <server
// message>, statusCode, code, category: 'auth'}): message is the bare SDK text
// "Authentication required" and the agent's own reason lives only in data.details.
// The wire shape is real; the details strings below are invented server text.
const rpc = (message: string, data?: unknown) => new RpcRequestError('session/prompt', { code: AUTH_REQUIRED, message, data });
const msg = (e: unknown) => (e as Error).message;

describe('r3: reason carried in data is not lost', () => {
  it.each([
    ['codebuddy', { details: 'Your current plan does not include access to claude-opus-4.5. Upgrade to Pro.', statusCode: 403, code: 14001, category: 'auth' }],
    ['codebuddy', { details: 'Monthly credits exhausted for this subscription.', statusCode: 403, code: 14002, category: 'auth', quotaExceed: { used: 100, limit: 100 } }],
  ])('%s', (bin, data) => {
    const before = msg(rpc('Authentication required', data));
    const reason = data.details;
    expect(before).toContain(reason); // the error as it arrived carries the reason
    expect(msg(userFacingError(rpc('Authentication required', data), bin))).toContain(reason);
  });

  // A bare string in data is a diagnostic, not a reason: Grok's real signed-out error is
  // 'Authentication required' with data 'no auth method id provided'.
  it('a string in data is not shown', () => {
    expect(msg(userFacingError(rpc('Authentication required', 'Your plan does not include this model.'), 'devin')))
      .toBe("Devin isn't signed in on this computer – run `devin auth login` there, then try again.");
  });
});
