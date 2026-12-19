import { RpcRequestError } from './acp/connection';
import { AUTH_REQUIRED, userFacingError } from './agent';

const rpc = (message: string, data?: unknown) => new RpcRequestError('session/prompt', { code: AUTH_REQUIRED, message, data });
const msg = (e: unknown) => (e as Error).message;

// agentText appends "." to any part not ending in ASCII . ! ? – the agent's own text gains a
// character it never sent. Wire shapes REAL (CodeBuddy data.details; Kimi "Authentication
// required: <provider body.message>"); the reason strings are INVENTED.
describe('the agent\'s text is shown as sent, without an added full stop', () => {
  it('codebuddy: Chinese full stop gets an ASCII one after it', () => {
    const reason = '您的套餐不支持该模型，请升级。';
    expect(msg(userFacingError(rpc('Authentication required', { details: reason, statusCode: 403, category: 'auth' }), 'codebuddy'))).not.toContain('。.');
  });
  it('kimi: a URL at the end gets a full stop glued to it', () => {
    const m = 'Authentication required: Upgrade at https://www.kimi.com/membership/pricing';
    expect(msg(userFacingError(rpc(m), 'kimi'))).not.toContain('pricing.');
  });
});
