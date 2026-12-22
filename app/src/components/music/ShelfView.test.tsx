// @vitest-environment happy-dom
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import type { MusicItem, Shelf } from '@/data/music/types';
import { ShelfView } from './ShelfView';

vi.mock('./TrackMenu', () => ({ TrackMenu: () => null }));

const item = (id: string, wide: boolean): MusicItem => ({
  kind: wide ? 'video' : 'song',
  id,
  title: id,
  subtitle: '',
  artists: [],
  album: null,
  thumbnail: `https://example.test/${id}.jpg`,
  wide,
  durationSec: null,
  explicit: false,
});

/** The outermost aspect ratio of each card's art. */
const frames = (layout: Shelf['layout']) => {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(
    <MemoryRouter>
      <ShelfView shelf={{ title: 'Mixed', layout, items: [item('square', false), item('wide', true)], seeAll: null } as Shelf} />
    </MemoryRouter>,
  );
  return [...host.querySelectorAll('li')].map((li) => li.querySelector<HTMLElement>('[style*="aspect-ratio"]')!.style.aspectRatio);
};

describe('a shelf mixing square and wide art', () => {
  it('gives every card the shelf’s frame', () => {
    expect(frames('square' as Shelf['layout'])).toEqual(['1 / 1', '1 / 1']);
    expect(new Set(frames('video'))).toEqual(new Set([`${16 / 9} / 1`]));
  });
});
