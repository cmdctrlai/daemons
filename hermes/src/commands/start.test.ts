import { hermesVersionWarning, parseHermesVersion, versionAtLeast } from './start';

describe('parseHermesVersion', () => {
  it.each([
    { out: 'Hermes Agent v0.21.6+199.g1744a19 (2026.9.24) · upstream 1744a19e', want: '0.21.6' },
    { out: 'hermes 1.2.3\n', want: '1.2.3' },
    { out: 'unknown', want: undefined },
  ])('$out', ({ out, want }) => {
    expect(parseHermesVersion(out)).toBe(want);
  });
});

describe('versionAtLeast', () => {
  it.each([
    { v: '0.21.4', min: '0.21.4', want: true },
    { v: '0.21.6', min: '0.21.4', want: true },
    { v: '0.22.0', min: '0.21.4', want: true },
    { v: '1.0.0', min: '0.21.4', want: true },
    { v: '0.21.3', min: '0.21.4', want: false },
    { v: '0.9.9', min: '0.21.4', want: false },
  ])('$v >= $min is $want', ({ v, min, want }) => {
    expect(versionAtLeast(v, min)).toBe(want);
  });
});

describe('hermesVersionWarning', () => {
  const ok = { status: 0, stdout: 'Hermes Agent v0.21.6+199.g1744a19 (2026.9.24)', stderr: '' };
  it.each([
    { name: 'current version', run: ok, want: undefined },
    { name: 'unparseable version', run: { ...ok, stdout: 'Hermes Agent dev' }, want: undefined },
    { name: 'old version', run: { ...ok, stdout: 'Hermes Agent v0.21.3' }, want: 'Hermes 0.21.3 is older than 0.21.4. Run: hermes update' },
    {
      name: 'missing binary',
      run: { error: new Error('spawn /x/hermes ENOENT'), status: null, stdout: '', stderr: '' },
      want: 'Unable to run Hermes at "/x/hermes": spawn /x/hermes ENOENT. Install Hermes Agent or set HERMES_BIN.',
    },
    {
      name: '--version fails but Hermes runs',
      run: { status: 1, stdout: '', stderr: 'RuntimeError: no dependency environment is committed for this install\n' },
      want: 'Could not read the Hermes version ("/x/hermes --version" exited 1: RuntimeError: no dependency environment is committed for this install). Turns will still run; if they fail, see the Hermes output in this log.',
    },
  ])('$name', ({ run, want }) => {
    expect(hermesVersionWarning('/x/hermes', run)).toBe(want);
  });
});
