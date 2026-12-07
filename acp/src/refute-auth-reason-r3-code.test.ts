import { RpcRequestError } from './acp/connection';
import { userFacingError } from './agent';

const rpc = (code: number, message: string, data?: unknown) => new RpcRequestError('session/prompt', { code, message, data });
const msg = (e: unknown) => (e as Error).message;

describe("r3: fx's sign-in code keeps the rest of its message", () => {
  // REAL text: fx credentials.zig missing_google_credential_message, sent on -32600 from initialize.
  it('fx: Google message keeps the API-key alternatives', () => {
    const m = 'fx needs a Google login or Gemini API key for this model. Run fx login google, fx login google --api-key, or set GEMINI_API_KEY.';
    expect(msg(userFacingError(rpc(-32600, m), 'fx'))).toContain('GEMINI_API_KEY');
  });
});
