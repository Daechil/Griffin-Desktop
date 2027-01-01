// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { GUIDE_KEY, TIP_IDS } from './firstRun';
import { adoptFirstRun, GUIDE_PAGE_COUNT, resetGuideForTests, useGuide } from './guideStore';

const saved = () => JSON.parse(localStorage.getItem(GUIDE_KEY) ?? 'null');
const guide = () => useGuide.getState();

beforeEach(() => {
  localStorage.clear();
  resetGuideForTests();
});

describe('guide state', () => {
  it('waits to open for a new listener, and stays closed for everyone else', () => {
    adoptFirstRun();
    expect(guide().phase).toBe('closed');
    localStorage.setItem(GUIDE_KEY, JSON.stringify({ state: 'pending', closedTips: [], aiAsked: false, aiSkipped: false }));
    adoptFirstRun();
    expect(guide().phase).toBe('waiting');
  });

  it('opens again on the next launch until it is finished', () => {
    localStorage.setItem(GUIDE_KEY, JSON.stringify({ state: 'pending', closedTips: [], aiAsked: false, aiSkipped: false }));
    adoptFirstRun();
    expect(guide().phase).toBe('waiting');
    guide().finish(false);
    expect(guide().phase).toBe('closed');
    expect(saved()).toMatchObject({ state: 'done', aiSkipped: true });
    resetGuideForTests();
    adoptFirstRun();
    expect(guide().phase).toBe('closed');
  });

  it('moves through its pages and no further', () => {
    guide().replay();
    guide().back();
    expect(guide().page).toBe(0);
    for (let i = 0; i < 20; i++) guide().next();
    expect(guide().page).toBe(GUIDE_PAGE_COUNT - 1);
    expect(GUIDE_PAGE_COUNT).toBe(8);
  });

  it('steps aside for a shortcut without counting as finished, and comes back to the same page', () => {
    localStorage.setItem(GUIDE_KEY, JSON.stringify({ state: 'pending', closedTips: [], aiAsked: false, aiSkipped: false }));
    adoptFirstRun();
    guide().opened();
    guide().next();
    guide().next();
    guide().leaveFor('/home', '/spotify');
    expect(guide()).toMatchObject({ phase: 'away', page: 2, awayFrom: '/home', awayTo: '/spotify' });
    expect(saved().state).toBe('pending');
    guide().resume();
    expect(guide()).toMatchObject({ phase: 'waiting', page: 2 });
  });

  it('replays from the first page, leaving the tips and the AI question as they were', () => {
    localStorage.setItem(GUIDE_KEY, JSON.stringify({ state: 'done', closedTips: ['sources'], aiAsked: true, aiSkipped: false }));
    adoptFirstRun();
    guide().replay();
    expect(guide()).toMatchObject({ phase: 'waiting', page: 0 });
    expect(saved()).toMatchObject({ state: 'done', closedTips: ['sources'], aiAsked: true });
  });

  it('remembers the AI question was asked, and that a key arrived', () => {
    guide().askedAboutAi();
    expect(saved().aiAsked).toBe(true);
    guide().finish(false);
    expect(guide().aiSkipped).toBe(true);
    guide().keySaved();
    expect(saved().aiSkipped).toBe(false);
  });

  it('closes tips one by one, and brings them all back when asked', () => {
    guide().resetTips();
    guide().closeTip('sources');
    guide().closeTip('sources');
    expect(saved().closedTips).toEqual(['sources']);
    guide().resetTips();
    expect(saved().closedTips).toEqual([]);
  });

  it('reads a damaged record as finished', () => {
    for (const raw of ['{', '[]', '"pending"', '{"state":"?"}']) {
      localStorage.setItem(GUIDE_KEY, raw);
      resetGuideForTests();
      adoptFirstRun();
      expect(guide().phase).toBe('closed');
      expect(guide().closedTips).toEqual([...TIP_IDS]);
    }
  });
});
