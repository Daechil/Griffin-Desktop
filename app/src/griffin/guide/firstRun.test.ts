import { describe, expect, it, vi } from 'vitest';
import { decideFirstRun, GUIDE_KEY, TIP_IDS, type FirstRunConfig, type GuideStorage } from './firstRun';

function storage(seed: Record<string, string> = {}): GuideStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(seed));
  return {
    data,
    keys: () => [...data.keys()],
    get: (key) => data.get(key) ?? null,
    set: (key, value) => void data.set(key, value),
  };
}

const config = (saved: Record<string, unknown> | null, hadFile = false): FirstRunConfig => ({
  get: vi.fn(async () => saved),
  hadFile: vi.fn(async () => hadFile),
});

const record = (s: ReturnType<typeof storage>) => JSON.parse(s.data.get(GUIDE_KEY) ?? 'null');

describe('who sees the first-run guide', () => {
  it('shows it to someone with no trace of the app', async () => {
    const s = storage();
    expect(await decideFirstRun(s, config({}))).toBe('new');
    expect(record(s)).toMatchObject({ state: 'pending', closedTips: [] });
  });

  // Every one of these is someone who has run the app before the guide existed.
  it.each(['bitchord:player', 'bitchord:presence-id', 'bitchord:theme', 'griffin:locale', 'griffin:lyrics-ai:v1'])(
    'never shows it to someone whose storage has %s',
    async (key) => {
      const s = storage({ [key]: 'x' });
      const file = config({});
      expect(await decideFirstRun(s, file)).toBe('existing');
      expect(record(s)).toMatchObject({ state: 'done', closedTips: [...TIP_IDS] });
      // Said at once, from storage alone.
      expect(file.get).not.toHaveBeenCalled();
    },
  );

  it('never shows it to someone whose settings file outlived the app', async () => {
    const s = storage();
    expect(await decideFirstRun(s, config({ player: { volume: 1 } }))).toBe('existing');
    expect(record(s)).toMatchObject({ state: 'done', closedTips: [...TIP_IDS] });
  });

  it('counts a settings file that cannot be read as a trace', async () => {
    const s = storage();
    expect(await decideFirstRun(s, config({}, true))).toBe('existing');
  });

  const unreadable: [string, FirstRunConfig | undefined][] = [
    ['answers nothing', config(null)],
    ['fails', { get: () => Promise.reject(new Error('blocked')), hadFile: async () => false }],
    ['is missing', undefined],
  ];
  it.each(unreadable)('keeps quiet when the settings file %s', async (_, file) => {
    const s = storage();
    expect(await decideFirstRun(s, file)).toBe('existing');
    expect(record(s).state).toBe('done');
  });

  it('decides once: later launches keep what was written', async () => {
    const saved = JSON.stringify({ state: 'pending', closedTips: ['sources'], aiAsked: true, aiSkipped: false });
    const s = storage({ [GUIDE_KEY]: saved, 'bitchord:player': '{}' });
    expect(await decideFirstRun(s, config({ player: {} }))).toBe('decided');
    expect(s.data.get(GUIDE_KEY)).toBe(saved);
  });

  it('looks at storage before its first await, so what the app writes next cannot count', async () => {
    const s = storage();
    const verdict = decideFirstRun(s, config({}));
    s.set('bitchord:player', '{}');
    expect(await verdict).toBe('new');
  });

  it('ignores keys that belong to something else', async () => {
    expect(await decideFirstRun(storage({ 'theme-helper': '1' }), config({}))).toBe('new');
  });

  it('is quiet when storage is blocked', async () => {
    const blocked: GuideStorage = {
      keys: () => {
        throw new Error('blocked');
      },
      get: () => {
        throw new Error('blocked');
      },
      set: () => {
        throw new Error('blocked');
      },
    };
    expect(await decideFirstRun(blocked, config({}))).toBe('existing');
  });
});

describe('the boot module', () => {
  it('is the first thing main.tsx imports, and imports nothing itself', async () => {
    const sources = import.meta.glob(['/src/main.tsx', '/src/griffin/guide/firstRun.ts', '/src/griffin/guide/boot.ts'], {
      query: '?raw',
      import: 'default',
      eager: true,
    }) as Record<string, string>;
    const imports = [...sources['/src/main.tsx']!.matchAll(/^import .*?['"]([^'"]+)['"];/gm)].map((m) => m[1]);
    expect(imports[0]).toBe('@/griffin/guide/boot');
    expect([...sources['/src/griffin/guide/boot.ts']!.matchAll(/^import .*?['"]([^'"]+)['"];/gm)].map((m) => m[1])).toEqual([
      './firstRun',
    ]);
    expect(sources['/src/griffin/guide/firstRun.ts']).not.toMatch(/^import (?!type)/m);
  });
});
