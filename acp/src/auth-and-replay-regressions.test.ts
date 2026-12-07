import { RpcRequestError } from './acp/connection';
import type { SessionUpdate } from './acp/types';
import { AUTH_REQUIRED, userFacingError } from './agent';
import { Replay } from './turns';

const rpc = (message: string) => new RpcRequestError('session/prompt', { code: AUTH_REQUIRED, message });
const msg = (err: unknown) => (err as Error).message;

describe("an auth refusal with the server's reason shows it, then the sign-in hint", () => {
  // Kimi maps any provider 401/403 to authRequired(void 0, serverMessage), so the
  // server's own wording follows "Authentication required: ". Only the agent knows
  // whether that is a plan refusal or a sign-out, so both reach the user.
  it.each([
    'Authentication required: Your subscription has expired. Renew it to keep using Kimi Code.',
    'Authentication required: No active subscription for this account.',
    'Authentication required: Your current subscription doesn’t have access to this feature.',
    'Authentication required: provider coding-plan has no credential configured',
  ])('%s', (m) => {
    const shown = msg(userFacingError(rpc(m), 'kimi'));
    expect(shown).toContain(m);
    expect(shown).toMatch(/\. If you're signed out, (run `kimi login`|sign in to Kimi [\w ]+) there\.$/);
  });

  it('a bare sign-in message still gets only the hint', () => {
    expect(msg(userFacingError(rpc('Authentication required'), 'kimi'))).toMatch(/^Kimi [\w ]+ isn't signed in on this computer – .* there, then try again\.$/);
  });
});

const user = (text: string) => ({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text } }) as SessionUpdate;
const agent = (text: string): SessionUpdate => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const wrap = (s: string) => `<system-reminder>\n${s}\n</system-reminder>`;
const shown = (updates: SessionUpdate[]) => {
  const r = new Replay('sess');
  updates.forEach((u) => r.add(u));
  return r.entries().map((e) => `${e.role}:${e.content}`);
};

describe('a replayed reminder chunk', () => {
  // Kimi 2.8.1 `continue` on an interrupted turn: assistant(partial), user(reminder), assistant(rest),
  // replayed with no messageIds (projectHistoryToSessionUpdates).
  it('does not glue the two agent messages around it', () => {
    const updates = [
      user('fix the build'),
      agent('Looking at the failing step.'),
      user(wrap('No new user message was sent. Continue the interrupted work from where it stopped; do not repeat steps that already completed.')),
      agent('The build passes now.'),
    ];
    expect(shown(updates)).toEqual(['USER:fix the build', 'AGENT:Looking at the failing step.', 'AGENT:The build passes now.']);
  });

  it('keeps user text that begins with a reminder block the user pasted', () => {
    const typed = '<system-reminder>\nfoo\n</system-reminder>\n    why is this in my transcript?';
    expect(shown([user(typed)])).toEqual([`USER:${typed}`]);
  });
});
