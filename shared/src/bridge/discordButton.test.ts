import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DISCORD_BUTTON_1,
  DEFAULT_DISCORD_BUTTON_2,
  DISCORD_APP_NAME,
  DISCORD_BUTTON_LABEL_MAX,
  DISCORD_PROJECT_URL,
  discordButtonLabel,
} from './discordButton';

const track = { title: 'A Song Title That Runs Well Past Thirty-Two Characters', artist: 'Artist', album: null };

describe('discordButtonLabel', () => {
  it('fills in the variables', () => {
    expect(discordButtonLabel('Hear {artist_name}', 'Listen', track)).toBe('Hear Artist');
  });

  it("keeps a long song name inside Discord's limit", () => {
    const label = discordButtonLabel('Play {song_name}', 'Listen', track);
    expect([...label].length).toBeLessThanOrEqual(DISCORD_BUTTON_LABEL_MAX);
    expect(label.endsWith('…')).toBe(true);
  });

  it('falls back when a variable leaves nothing', () => {
    expect(discordButtonLabel('{album_name}', 'Listen', track)).toBe('Listen');
  });

  it('never cuts an emoji in half', () => {
    const label = discordButtonLabel('🎵'.repeat(40), 'Listen', track);
    expect(label).toBe(`${'🎵'.repeat(31)}…`);
  });

  it('uses Griffin branding for default Discord button and repository URL', () => {
    expect(DISCORD_APP_NAME).toBe('Griffin');
    expect(DEFAULT_DISCORD_BUTTON_1).toBe('Listen on YouTube Music');
    expect(DEFAULT_DISCORD_BUTTON_2).toBe('Visit Griffin');
    expect(DISCORD_PROJECT_URL).toBe('https://github.com/Daechil/Griffin-Desktop');
    expect(discordButtonLabel('', DEFAULT_DISCORD_BUTTON_2, track)).toBe('Visit Griffin');
  });
});
