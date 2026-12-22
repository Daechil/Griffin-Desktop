// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushDownloads, setDownloadedEntry, useDownloads } from './downloadedStore';

const toast = vi.hoisted(() => vi.fn());
vi.mock('@/state/toast', () => ({ toast }));

const saved = () => JSON.parse(localStorage.getItem('bitchord:downloaded-tracks') ?? '{}');

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  useDownloads.setState({ downloaded: {}, meta: {} });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('writes the list once for songs saved close together, and at once as the window closes or hides', () => {
  const write = vi.spyOn(Storage.prototype, 'setItem');
  for (const id of ['a', 'b', 'c']) setDownloadedEntry(id, `${id}.flac`);
  expect(Object.keys(useDownloads.getState().downloaded)).toEqual(['a', 'b', 'c']);
  expect(write).not.toHaveBeenCalled();
  vi.runAllTimers();
  expect(write).toHaveBeenCalledTimes(2); // paths and details
  expect(Object.keys(saved())).toEqual(['a', 'b', 'c']);

  setDownloadedEntry('a', null);
  window.dispatchEvent(new Event('pagehide'));
  expect(Object.keys(saved())).toEqual(['b', 'c']);
  setDownloadedEntry('b', null);
  window.dispatchEvent(new Event('beforeunload'));
  expect(Object.keys(saved())).toEqual(['c']);
  setDownloadedEntry('c', null);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(Object.keys(saved())).toEqual(['c']); // still in view
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  expect(Object.keys(saved())).toEqual([]);
});

it('says once that the list could not be saved', () => {
  const setItem = () => {
    throw new DOMException('full', 'QuotaExceededError');
  };
  vi.stubGlobal('localStorage', { setItem });
  for (const id of ['a', 'b']) {
    setDownloadedEntry(id, `${id}.flac`);
    flushDownloads();
  }
  expect(toast).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
  setDownloadedEntry('c', 'c.flac');
  flushDownloads();
  expect(Object.keys(saved())).toEqual(['a', 'b', 'c']);
});
