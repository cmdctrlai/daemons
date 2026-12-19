#!/usr/bin/env node
// Stand-in CLI for stop and shutdown edges. STUBBORN exits on SIGINT without confirming the stop.
// PARTIAL emits an answer, then waits; SIGINT ends it as turn.cancelled. ANSWERED is STUBBORN after an answer.
// FAILANS answers, then the turn fails. SIGNIN fails before a session.
// DELAY (DELAY800) reports the session after 400ms (800ms), answers 400ms later; SIGINT ends it as turn.cancelled.
// `session stop` exits FAKE_STOP_CODE (default 0). Anything else answers "echo: <prompt>".
// FAKE_PPLX_LOG, when set, gets one JSON line per invocation.
const fs = require('fs');
const argv = process.argv.slice(2);
const log = (o) => process.env.FAKE_PPLX_LOG && fs.appendFileSync(process.env.FAKE_PPLX_LOG, JSON.stringify({ pid: process.pid, argv, ...o }) + '\n');
let seq = 0;
const emit = (e) => process.stdout.write(JSON.stringify({ schema_version: 1, seq: ++seq, ...e }) + '\n');
if (argv[1] === 'session' && argv[2] === 'stop') { log({}); process.exit(Number(process.env.FAKE_STOP_CODE || 0)); }
let prompt = '';
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  log({ prompt });
  if (prompt.includes('SIGNIN')) { emit({ type: 'error', error: 'not signed in', code: 'sign_in_required' }); process.exit(3); }
  const ri = argv.indexOf('--resume');
  const thread = ri >= 0 ? argv[ri + 1] : 'thread-' + process.pid;
  const web_url = 'https://www.perplexity.ai/computer/tasks/' + thread;
  if (prompt.includes('DELAY')) {
    process.on('SIGINT', () => {
      log({ sigint: true });
      if (!prompt.includes('STUBBORN')) emit({ type: 'turn.cancelled', turn_key: 't1', by: 'exec' });
      process.exit(130);
    });
    const at = prompt.includes('DELAY800') ? 800 : 400;
    setTimeout(() => emit({ type: 'session.started', thread_id: thread, web_url, resumed: ri >= 0 }), at);
    setTimeout(() => {
      emit({ type: 'item.completed', turn_key: 't1', item: { id: 'a1', kind: 'answer_markdown', markdown: 'echo: ' + prompt } });
      emit({ type: 'turn.completed', turn_key: 't1', status: 'completed' });
      process.exit(0);
    }, at + 400);
    return;
  }
  emit({ type: 'session.started', thread_id: thread, web_url, resumed: ri >= 0 });
  emit({ type: 'turn.started', turn_key: 't1' });
  emit({ type: 'item.completed', turn_key: 't1', item: { id: 's1', kind: 'step', title: 'Read', tool_name: 'read_file', status: 'completed' } });
  if (prompt.includes('FAILANS')) {
    emit({ type: 'item.completed', turn_key: 't1', item: { id: 'a1', kind: 'answer_markdown', markdown: 'answer before failure' } });
    emit({ type: 'turn.failed', turn_key: 't1', error: { message: 'Out of credits.' } });
    process.exit(9);
  }
  if (prompt.includes('STUBBORN') || prompt.includes('PARTIAL') || prompt.includes('ANSWERED')) {
    if (prompt.includes('PARTIAL') || prompt.includes('ANSWERED')) emit({ type: 'item.completed', turn_key: 't1', item: { id: 'a1', kind: 'answer_markdown', markdown: 'partial answer' } });
    process.on('SIGINT', () => {
      log({ sigint: true });
      if (prompt.includes('PARTIAL')) emit({ type: 'turn.cancelled', turn_key: 't1', by: 'exec' });
      process.exit(130);
    });
    setInterval(() => {}, 1000);
    return;
  }
  emit({ type: 'item.completed', turn_key: 't1', item: { id: 'a1', kind: 'answer_markdown', markdown: 'echo: ' + prompt } });
  emit({ type: 'turn.completed', turn_key: 't1', status: 'completed' });
  process.exit(0);
});
