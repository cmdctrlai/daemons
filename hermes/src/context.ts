import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, join, relative } from 'path';
import { ConfigManager } from '@cmdctrl/daemon-sdk';

export const DAEMON_NAME = 'hermes';
export const AGENT_TYPE = 'hermes';

// Read from package.json rather than hardcoding. A constant that drifts below the
// published version makes the server push an update the new build also fails to
// satisfy, so the daemon reinstalls itself forever.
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

/** The oldest Hermes Agent release with `chat --format stream-json`. */
export const MIN_HERMES_VERSION = '0.21.4';

/** What a turn that ended without a reply reports as its result. */
export const NO_REPLY = '(Hermes produced no reply)';

/**
 * Path to the `hermes` executable. Override with HERMES_BIN. The installer puts
 * it in ~/.local/bin, which a daemon started from launchd or a login script may
 * not have on PATH.
 */
export function hermesBin(): string {
  if (process.env.HERMES_BIN) return process.env.HERMES_BIN;
  const local = join(homedir(), '.local', 'bin', 'hermes');
  return existsSync(local) ? local : 'hermes';
}

/**
 * The state directory the `hermes` CLI uses, resolved as it does: HERMES_HOME
 * naming a profile dir wins; otherwise the root's sticky `hermes profile use`
 * choice applies. Read on every call so a profile switch takes effect live.
 */
export function hermesHome(): string {
  const native = join(homedir(), '.hermes');
  const env = expandHome(process.env.HERMES_HOME?.trim() ?? '');
  if (env && basename(dirname(env)) === 'profiles') return env;
  const home = env || native;
  const root = relative(native, home).startsWith('..') ? home : native;
  try {
    const name = readFileSync(join(root, 'active_profile'), 'utf-8').replace(/^﻿/, '').trim().toLowerCase();
    const profile = join(root, 'profiles', name);
    if (name && name !== 'default' && existsSync(profile)) return profile;
  } catch { /* no saved profile */ }
  return home;
}

/** `$VAR`, `${VAR}` then a leading `~`, as Python's expandvars and expanduser do; unset variables stay literal. */
function expandHome(path: string): string {
  const vars = path.replace(/\$(\w+|\{[^}]*\})/g, (whole, name: string) => {
    const value = process.env[name.replace(/^\{|\}$/g, '')];
    return value === undefined ? whole : value;
  });
  return vars === '~' || vars.startsWith('~/') ? homedir() + vars.slice(1) : vars;
}

export function stateDbPath(): string {
  return join(hermesHome(), 'state.db');
}
