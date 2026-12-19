#!/usr/bin/env node
// Fake perplexity. Mirrors real CLI arg check: --resume must be a UUID-ish id (real CLI: exit 2 invalid_arguments for PENDING-abc).
// LATE in prompt: session.started after 800ms. All exec runs continue until SIGINT, then turn.cancelled + exit 130.
const fs = require('fs');
const crypto = require('crypto');
const argv = process.argv.slice(2);
const log = (o) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, argv, t: Date.now(), ...o }) + '\n');
let seq = 0;
const emit = (e) => process.stdout.write(JSON.stringify({ schema_version: 1, seq: ++seq, ...e }) + '\n');
if (argv[1] === 'session' && argv[2] === 'stop') { log({}); process.stdout.write('{}\n'); process.exit(0); }
let prompt = '';
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  log({ prompt });
  const ri = argv.indexOf('--resume');
  if (ri >= 0 && !/^[0-9a-f-]{36}$/.test(argv[ri + 1])) {
    emit({ type: 'error', error: '--resume takes a session ID, its link, or last', code: 'invalid_arguments' });
    process.exit(2);
  }
  const thread = ri >= 0 ? argv[ri + 1] : crypto.randomUUID();
  process.on('SIGINT', () => { log({ sigint: true }); emit({ type: 'turn.cancelled', turn_key: 't', by: 'exec' }); process.exit(130); });
  const go = () => {
    emit({ type: 'session.started', thread_id: thread, web_url: 'https://x/' + thread, resumed: ri >= 0 });
    emit({ type: 'item.started', turn_key: 't', item: { id: 's', kind: 'step', title: 'Work', tool_name: 'x' } });
  };
  if (prompt.includes('LATE')) setTimeout(go, 800); else go();
  setInterval(() => {}, 1000);
});
