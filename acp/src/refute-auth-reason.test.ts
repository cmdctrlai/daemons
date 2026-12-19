import { RpcRequestError } from './acp/connection';
import { AUTH_REQUIRED, userFacingError } from './agent';

const rpc = (message: string, code = AUTH_REQUIRED) => new RpcRequestError('session/prompt', { code, message });
const msg = (err: unknown) => (err as Error).message;

describe('a plan or subscription refusal shows the agent\'s own message', () => {
  it.each([
    ['grok', 'Your subscription does not authorize access to grok-4-heavy.'],
    ['devin', 'Upgrade required: you are logged in, but your plan does not include this model.'],
    ['grok', 'Unauthorized (403) – SuperGrok subscription required for this model'],
  ])('%s: %s', (bin, m) => {
    expect(msg(userFacingError(rpc(m), bin))).toContain(m);
  });
});
