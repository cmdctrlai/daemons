import { mkdtempSync, appendFileSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { History } from './history';

function seeded(n: number) {
  const h = new History(mkdtempSync(join(tmpdir(), 'pplx-hist-')));
  const ids = Array.from({ length: n }, (_, i) => h.append('th-1', i % 2 ? 'AGENT' : 'USER', `m${i}`)!.uuid);
  return { h, ids };
}

describe('History.page', () => {
  const cases = [
    { name: 'last N by default', limit: 2, before: undefined, after: undefined, want: ['m3', 'm4'], hasMore: true },
    { name: 'all when the limit covers them', limit: 10, before: undefined, after: undefined, want: ['m0', 'm1', 'm2', 'm3', 'm4'], hasMore: false },
    { name: 'before a uuid', limit: 2, before: 3, after: undefined, want: ['m1', 'm2'], hasMore: true },
    { name: 'before the first is empty', limit: 2, before: 0, after: undefined, want: [], hasMore: false },
    { name: 'after a uuid', limit: 10, before: undefined, after: 2, want: ['m3', 'm4'], hasMore: false },
  ];
  it.each(cases)('$name', ({ limit, before, after, want, hasMore }) => {
    const { h, ids } = seeded(5);
    const page = h.page('th-1', limit, before !== undefined ? ids[before] : undefined, after !== undefined ? ids[after] : undefined);
    expect(page.messages.map((m) => m.content)).toEqual(want);
    expect(page.hasMore).toBe(hasMore);
  });

  it('survives a new instance (daemon restart) and a torn last line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pplx-hist-'));
    new History(dir).append('th-2', 'USER', 'hi');
    appendFileSync(join(dir, 'th-2.jsonl'), '{"uuid":"torn');
    expect(new History(dir).read('th-2').map((m) => m.content)).toEqual(['hi']);
  });

  it.each(['../escape', 'a/b', ''])('refuses unsafe session id %p', (id) => {
    const dir = mkdtempSync(join(tmpdir(), 'pplx-hist-'));
    const h = new History(dir);
    expect(h.append(id, 'USER', 'x')).toBeNull();
    expect(h.read(id)).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('unknown session is empty', () => {
    expect(seeded(0).h.page('nope', 10)).toEqual({ messages: [], hasMore: false, oldestUuid: undefined, newestUuid: undefined });
  });
});

describe('History.move', () => {
  const cases = [
    { name: 'moves a transcript to a new id', from: ['hi'], to: [] as string[], ok: true, wantFrom: [] as string[], wantTo: ['hi'] },
    { name: 'nothing to move', from: [] as string[], to: [] as string[], ok: false, wantFrom: [] as string[], wantTo: [] as string[] },
    { name: 'never overwrites the target', from: ['hi'], to: ['kept'], ok: false, wantFrom: ['hi'], wantTo: ['kept'] },
  ];
  it.each(cases)('$name', ({ from, to, ok, wantFrom, wantTo }) => {
    const h = new History(mkdtempSync(join(tmpdir(), 'pplx-hist-')));
    from.forEach((m) => h.append('PENDING-1', 'USER', m));
    to.forEach((m) => h.append('th-1', 'USER', m));
    expect(h.move('PENDING-1', 'th-1')).toBe(ok);
    expect(h.read('PENDING-1').map((m) => m.content)).toEqual(wantFrom);
    expect(h.read('th-1').map((m) => m.content)).toEqual(wantTo);
  });

  it('refuses an unsafe target id', () => {
    const h = new History(mkdtempSync(join(tmpdir(), 'pplx-hist-')));
    h.append('PENDING-1', 'USER', 'hi');
    expect(h.move('PENDING-1', '../escape')).toBe(false);
    expect(h.read('PENDING-1').map((m) => m.content)).toEqual(['hi']);
  });
});
