import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { hermesHome } from './context';

jest.mock('os', () => ({ ...jest.requireActual('os'), homedir: jest.fn(jest.requireActual('os').homedir) }));

describe('hermesHome', () => {
  let home: string;
  const saved = process.env.HERMES_HOME;
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-ctx-')));
    jest.mocked(os.homedir).mockReturnValue(home);
    delete process.env.HERMES_HOME;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = saved;
    delete process.env.HERMES_CTX_ROOT;
    fs.rmSync(home, { recursive: true, force: true });
  });

  // Paths are relative to the temp HOME; `files` maps a path to its contents, '' for a dir.
  // `rawEnv` is HERMES_HOME verbatim; $HERMES_CTX_ROOT is the temp HOME.
  const cases: Array<{ name: string; env?: string; rawEnv?: string; files: Record<string, string>; want: string }> = [
    { name: 'defaults to ~/.hermes', files: {}, want: '.hermes' },
    { name: 'follows the sticky profile', files: { '.hermes/active_profile': 'work\n', '.hermes/profiles/work': '' }, want: '.hermes/profiles/work' },
    { name: 'ignores the default profile', files: { '.hermes/active_profile': 'default' }, want: '.hermes' },
    { name: 'ignores a missing profile', files: { '.hermes/active_profile': 'gone' }, want: '.hermes' },
    { name: 'tolerates a BOM', files: { '.hermes/active_profile': '﻿work', '.hermes/profiles/work': '' }, want: '.hermes/profiles/work' },
    { name: 'a title-cased name matches the lowercase dir', files: { '.hermes/active_profile': 'Work', '.hermes/profiles/work': '' }, want: '.hermes/profiles/work' },
    { name: 'a title-cased default is the default', files: { '.hermes/active_profile': 'Default', '.hermes/profiles/default': '' }, want: '.hermes' },
    { name: 'HERMES_HOME naming a profile wins', env: 'custom/profiles/x', files: { '.hermes/active_profile': 'work', '.hermes/profiles/work': '' }, want: 'custom/profiles/x' },
    { name: 'a custom HERMES_HOME is its own root', env: 'custom', files: { 'custom/active_profile': 'work', 'custom/profiles/work': '' }, want: 'custom/profiles/work' },
    { name: 'a custom root ignores the native sticky profile', env: 'custom', files: { '.hermes/active_profile': 'work', '.hermes/profiles/work': '' }, want: 'custom' },
    { name: 'HERMES_HOME under ~/.hermes reads the native root', env: '.hermes', files: { '.hermes/active_profile': 'work', '.hermes/profiles/work': '' }, want: '.hermes/profiles/work' },
    { name: 'expands ~ in HERMES_HOME', rawEnv: '~/custom', files: {}, want: 'custom' },
    { name: 'expands $VAR in HERMES_HOME', rawEnv: '$HERMES_CTX_ROOT/custom', files: {}, want: 'custom' },
    { name: 'expands ${VAR} before naming a profile', rawEnv: '${HERMES_CTX_ROOT}/custom/profiles/x', files: {}, want: 'custom/profiles/x' },
    { name: 'an expanded ~/.hermes reads the native root', rawEnv: '~/.hermes', files: { '.hermes/active_profile': 'work', '.hermes/profiles/work': '' }, want: '.hermes/profiles/work' },
    { name: 'trims HERMES_HOME', rawEnv: ' ~/custom\n', files: {}, want: 'custom' },
    { name: 'a blank HERMES_HOME is the default', rawEnv: '  ', files: {}, want: '.hermes' },
  ];

  it.each(cases)('$name', ({ env, rawEnv, files, want }) => {
    process.env.HERMES_CTX_ROOT = home;
    for (const [rel, body] of Object.entries(files)) {
      const p = path.join(home, rel);
      if (body === '') fs.mkdirSync(p, { recursive: true });
      else {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, body);
      }
    }
    if (env) process.env.HERMES_HOME = path.join(home, env);
    if (rawEnv !== undefined) process.env.HERMES_HOME = rawEnv;
    expect(hermesHome()).toBe(path.join(home, want));
  });
});
