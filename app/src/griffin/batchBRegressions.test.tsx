// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAddonKey } from '@/addons/resolve';
import { useAddons } from '@/addons/store';
import { config } from '@/config';
import { useGriffinLossless } from '@/griffin/lossless/losslessStore';
import { resolveAlbumHref } from '@/shell/nowPlayingLinks';
import { usePlayer } from '@/state/player';
import { TrackMenu } from '@/components/music/TrackMenu';

vi.mock('@/playback/versionSwitch', () => ({
  versionsOf: vi.fn().mockResolvedValue({ isVideo: false }),
  useVersionSwitch: (selector: (s: { switching: string | null; missing: string[] }) => unknown) =>
    selector({ switching: null, missing: [] }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Batch B UI & key unification regressions (P2-8, P2-9)', () => {
  const prevDesktop = config.desktop;
  const prevAddons = useAddons.getState();
  const prevLossless = useGriffinLossless.getState();
  const prevPlayer = usePlayer.getState();

  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    (config as { desktop: boolean }).desktop = prevDesktop;
    useAddons.setState(prevAddons);
    useGriffinLossless.setState(prevLossless);
    usePlayer.setState(prevPlayer);
  });

  it('treats built-in lossless: keys identically to src: keys via isAddonKey and avoids YouTube link lookups (P2-8)', async () => {
    expect(isAddonKey('src:custom-1::999')).toBe(true);
    expect(isAddonKey('lossless:tidal:12345')).toBe(true);
    expect(isAddonKey('lossless:qobuz:67890')).toBe(true);
    expect(isAddonKey('BzYnNdJhZQw')).toBe(false);

    // Built-in lossless keys must short-circuit resolveAlbumHref without querying YouTube watch-queue
    expect(await resolveAlbumHref('lossless:tidal:12345', null)).toBeNull();
    expect(await resolveAlbumHref('lossless:qobuz:67890', null)).toBeNull();
  });

  it('shows manual quality-switch menu item in TrackMenu when only built-in lossless is enabled & verified (P2-9)', async () => {
    (config as { desktop: boolean }).desktop = true;
    useAddons.setState({
      loaded: true,
      playFromAddons: true,
      sources: [],
    });
    useGriffinLossless.setState({
      loaded: true,
      snapshot: {
        autoVerify: false,
        authMode: 'external',
        lastPersistError: null,
        pending: null,
        providers: {
          tidal: {
            id: 'tidal',
            label: 'Tidal',
            enabled: true,
            priority: 0,
            verified: true,
            expired: false,
            expiresAtMs: Date.now() + 3_600_000,
            suppressed: false,
          },
          qobuz: {
            id: 'qobuz',
            label: 'Qobuz',
            enabled: false,
            priority: 1,
            verified: false,
            expired: false,
            expiresAtMs: null,
            suppressed: false,
          },
        },
      },
    });
    usePlayer.setState({
      nowPlaying: {
        videoId: 'BzYnNdJhZQw',
        title: '밤편지',
        artist: '아이유',
        artworkUrl: null,
        durationSec: 253,
        streamInfo: '251 opus',
        stream: {
          codec: 'Opus',
          itag: '251',
          bitrateKbps: 140,
          sampleRateHz: 48000,
          channels: 2,
          mode: 'direct',
          client: 'VISIONOS',
        },
        format: '251 opus',
        loudnessDb: null,
      },
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const track = {
      videoId: 'BzYnNdJhZQw',
      title: '밤편지',
      artists: [{ name: '아이유', id: null }],
      album: { name: 'Palette', id: null },
      durationSec: 253,
      explicit: false,
      thumbnail: null,
      index: null,
      plays: null,
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter>
            <TrackMenu track={track} variant="now-playing" />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const trigger = container.querySelector('button');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
    });

    // Korean default label for trackMenu.upgradeQuality must be rendered even with 0 custom addons
    const bodyText = document.body.textContent ?? '';
    expect(bodyText).toMatch(/음질 업그레이드|Upgrade Quality/);
    qc.clear();
  });
});
