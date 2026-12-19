#!/usr/bin/env node
// Stand-in for `perplexity computer exec --json`, emitting the documented event
// shapes (schema_version 1). Doc-derived, not captured from a signed-in run.
// The prompt picks the scenario: SLOW waits for SIGINT, ASK asks a question,
// STUBBORN exits on SIGINT without confirming the stop, SIGNIN fails as not signed in; anything else answers "echo: <prompt>".
// FAKE_PPLX_LOG, when set, gets one JSON line per invocation: {argv, cwd, prompt}.
const fs = require('fs');
const crypto = require('crypto');

const argv = process.argv.slice(2);
let seq = 0;
const emit = (e) => process.stdout.write(JSON.stringify({ schema_version: 1, seq: ++seq, ...e }) + '\n');

if (argv[0] === 'computer' && argv[1] === 'session' && argv[2] === 'stop') {
  if (process.env.FAKE_PPLX_LOG) fs.appendFileSync(process.env.FAKE_PPLX_LOG, JSON.stringify({ argv, cwd: process.cwd() }) + '\n');
  process.stdout.write(JSON.stringify({ stopped: argv[3] }) + '\n');
  process.exit(0);
}

let prompt = '';
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  if (process.env.FAKE_PPLX_LOG) fs.appendFileSync(process.env.FAKE_PPLX_LOG, JSON.stringify({ argv, cwd: process.cwd(), prompt }) + '\n');
  if (prompt.includes('SIGNIN')) {
    emit({ type: 'error', error: 'not signed in: run perplexity login first', code: 'sign_in_required', recovery: 'sign_in' });
    process.exit(3);
  }
  const ri = argv.indexOf('--resume');
  const thread = ri >= 0 ? argv[ri + 1] : crypto.randomUUID();
  const web_url = `https://www.perplexity.ai/computer/tasks/${thread}`;
  emit({ type: 'session.started', thread_id: thread, web_url, resumed: ri >= 0, target: ri >= 0 ? null : 'here', target_name: null, incognito: false, working_directory: process.cwd() });
  emit({ type: 'turn.started', turn_key: 't1' });
  emit({ type: 'item.started', turn_key: 't1', item: { id: 's1', kind: 'step', title: 'Read README.md', tool_name: 'read_file', status: 'running' } });
  emit({ type: 'item.completed', turn_key: 't1', item: { id: 's1', kind: 'step', title: 'Read README.md', tool_name: 'read_file', status: 'completed' } });

  if (prompt.includes('SLOW') || prompt.includes('STUBBORN')) {
    process.on('SIGINT', () => {
      if (prompt.includes('SLOW')) emit({ type: 'turn.cancelled', turn_key: 't1', by: 'exec', privacy_state: 'normal' });
      process.exit(130);
    });
    setInterval(() => {}, 1000);
    return;
  }
  if (prompt.includes('ASK')) {
    emit({ type: 'interaction.requested', interaction_id: 'ia-1', kind: 'questions', item_id: null, title: 'Which branch?', options: [], detail: null,
      questions: [{ prompt: 'Which branch should I use?', options: [{ label: 'main', description: '' }, { label: 'dev', description: '' }], multiple: false, free_text: true, masked: false }] });
    emit({ type: 'error', error: 'the session needs input', code: 'interaction_required', thread_id: thread, web_url });
    process.exit(5);
  }
  emit({ type: 'item.completed', turn_key: 't1', item: { id: 'a1', kind: 'answer_markdown', markdown: `echo: ${prompt}` } });
  emit({ type: 'turn.completed', turn_key: 't1', status: 'completed', privacy_state: 'normal' });
  process.exit(0);
});
