import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DiscordNowPlaying, DiscordPresenceOptions } from '@bitchord/shared';
import { buildPresence } from '../../../extension/lib/discord';

const track = (artworkUrl: string | null) =>
  ({ videoId: 'abcdefghijk', title: 'Song', artist: 'Singer', artworkUrl, positionMs: 0, durationMs: 200_000, playbackRate: 1 }) as DiscordNowPlaying;
const options = (button1Visible: boolean) =>
  ({ activityName: '', activityType: 'listening', useDetails: false, button1Visible, button2Visible: false, button1Text: '', button2Text: '' }) as DiscordPresenceOptions;
const card = async (artworkUrl: string | null, button: boolean) => {
  const presence = await buildPresence('token', track(artworkUrl), options(button));
  return (presence.activities as Record<string, unknown>[])[0]!;
};

// BitChord-PC f29ae17b
describe('the Discord card', () => {
  afterEach(() => vi.unstubAllGlobals());
  /** Discord's mirror of the cover, which may not answer. */
  const mirror = (ok: boolean) => {
    vi.stubGlobal('browser', { declarativeNetRequest: { updateSessionRules: async () => {} } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([{ external_asset_path: 'external/cover' }]), { status: ok ? 200 : 500 })));
  };

  it.each([true, false])('names the application the cover belongs to (a button: %s)', async (button) => {
    mirror(true);
    const activity = await card('https://art.example/cover-of-a-song.jpg', button);
    expect(activity.assets).toMatchObject({ large_image: 'mp:external/cover' });
    expect(activity.application_id).toMatch(/^\d+$/);
    expect('buttons' in activity).toBe(button);
  });

  it('names it when Discord has no copy of the cover too', async () => {
    mirror(false);
    const activity = await card('https://art.example/unmirrored.jpg', false);
    expect(activity.assets).toMatchObject({ large_image: 'https://art.example/unmirrored.jpg' });
    expect(activity.application_id).toMatch(/^\d+$/);
  });

  it('names none with neither a cover nor a button', async () => {
    mirror(true);
    expect(await card(null, false)).not.toHaveProperty('application_id');
  });

  it('says nothing about the sound’s quality', async () => {
    mirror(true);
    expect(((await card('https://art.example/other.jpg', false)).assets as Record<string, unknown>).large_text).toBeNull();
  });
});
