// @vitest-environment happy-dom
// GRIFFIN: a refused anonymous session is replaced once for everyone, off the disk too, and not without end.
import { beforeEach, expect, it, vi } from 'vitest';

const create = vi.hoisted(() => vi.fn());
vi.mock('youtubei.js/web', () => ({ Innertube: { create }, Platform: { shim: {} }, UniversalCache: class {} }));

const remove = vi.fn(async (_key: string) => {});
let made = 0;
let tube: typeof import('./innertube');

beforeEach(async () => {
  vi.resetModules();
  vi.useRealTimers();
  remove.mockClear();
  made = 0;
  create.mockReset().mockImplementation(async () => ({ id: ++made, session: { cache: { remove }, context: { client: {} } } }));
  tube = await import('./innertube');
});

it('replaces the session, on disk as well, and shares it with everyone who held the old one', async () => {
  const refused = await tube.getInnertube();
  const [one, two] = await Promise.all([tube.renewAnonymousSession(refused), tube.renewAnonymousSession(refused)]);
  expect(one).not.toBe(refused);
  expect(two).toBe(one);
  expect(await tube.getInnertube()).toBe(one);
  expect(await tube.renewAnonymousSession(refused)).toBe(one);
  expect(create).toHaveBeenCalledTimes(2);
  expect(remove.mock.calls).toEqual([['innertube_session_data']]);
});

it('stops asking for new ones when they are refused as well, for a while', async () => {
  let now = 1_700_000_000_000;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  let held = await tube.getInnertube();
  for (let n = 0; n < 4; n++) held = (await tube.renewAnonymousSession(held))!;
  expect(await tube.renewAnonymousSession(held)).toBeNull();
  expect(await tube.getInnertube()).toBe(held);
  expect(create).toHaveBeenCalledTimes(5);
  now += 10 * 60_000 + 1;
  expect(await tube.renewAnonymousSession(held)).not.toBeNull();
  clock.mockRestore();
});

it('has none to give when YouTube can’t be reached, and tries afresh the next time', async () => {
  const refused = await tube.getInnertube();
  create.mockRejectedValueOnce(new Error('offline'));
  expect(await tube.renewAnonymousSession(refused)).toBeNull();
  expect(await tube.getInnertube()).toMatchObject({ id: 2 });
});
