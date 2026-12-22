// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { Sidebar } from './Sidebar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/data/music/queries', async (original) => ({
  ...(await original<object>()),
  useSignedIn: () => true,
  useLibraryPlaylists: () => ({
    data: [
      { kind: 'playlist', id: 'PL1', title: 'With cover', thumbnail: 'https://example.test/cover.jpg' },
      { kind: 'playlist', id: 'PL2', title: 'Without cover', thumbnail: null },
    ],
  }),
}));
vi.mock('@/data/spotify/queries', () => ({
  useSpotifyPlaylists: () => ({ data: [{ id: 's1', name: 'Spotify list', owner: null, imageUrl: 'https://example.test/s.jpg' }] }),
}));
vi.mock('@/extension/useSpotifyAuth', () => ({ useSpotifySignedIn: () => true }));
vi.mock('@/extension/useExtensionUpdate', () => ({ useExtensionUpdate: () => ({ state: 'none' }) }));
vi.mock('./softwareUpdate', () => ({ useSoftwareUpdate: () => null, openUpdateDialog: () => {} }));
vi.mock('./AccountButton', () => ({ AccountButton: () => null }));

describe('sidebar playlist covers', () => {
  it('shows the cover over the icon once loaded, and keeps the icon without one or on failure', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Sidebar />
        </MemoryRouter>,
      );
    });
    const row = (name: string) => [...container.querySelectorAll('a')].find((a) => a.textContent === name)!;

    const img = row('With cover').querySelector('img')!;
    expect(img.getAttribute('src')).toContain('example.test/cover.jpg');
    expect(img.className).toContain('opacity-0');
    expect(row('With cover').querySelector('svg')).not.toBeNull();
    await act(async () => {
      img.dispatchEvent(new Event('load'));
    });
    expect(img.className).toContain('opacity-100');

    expect(row('Without cover').querySelector('img')).toBeNull();
    expect(row('Without cover').querySelector('svg')).not.toBeNull();

    const spotify = row('Spotify list').querySelector('img')!;
    await act(async () => {
      spotify.dispatchEvent(new Event('error'));
    });
    expect(row('Spotify list').querySelector('img')).toBeNull();
    expect(row('Spotify list').querySelector('svg')).not.toBeNull();

    act(() => root.unmount());
    container.remove();
  });
});
