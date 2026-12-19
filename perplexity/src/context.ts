import { readFileSync } from 'fs';
import { join } from 'path';
import { ConfigManager } from '@cmdctrl/daemon-sdk';

export const DAEMON_NAME = 'perplexity';
export const AGENT_TYPE = 'perplexity';
export const PACKAGE_NAME = '@cmdctrl/perplexity';
export const BIN_NAME = 'cmdctrl-perplexity';

/** Read from package.json so the reported version can never fall behind the published one. */
function packageVersion(): string {
  for (const rel of [['..', 'package.json'], ['..', '..', 'package.json']]) {
    try {
      return JSON.parse(readFileSync(join(__dirname, ...rel), 'utf-8')).version;
    } catch { /* try the next candidate */ }
  }
  return 'unknown';
}

export const DAEMON_VERSION = packageVersion();

export const config = new ConfigManager(DAEMON_NAME);
