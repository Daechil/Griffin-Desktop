import { describe, expect, it } from 'vitest';
import {
  GRIFFIN_BETA_RELEASES_API,
  GRIFFIN_LATEST_RELEASE_API,
  compareSemver,
  isAllowedDownloadUrl,
  isNewerSemver,
  isPreReleaseVersion,
  parseSemver,
  releaseApiUrl,
} from './updateSemver';

describe('griffin updateSemver', () => {
  it('parses SemVer core and prerelease versions and rejects malformed inputs', () => {
    expect(parseSemver('v3.0.0-beta.1')).toEqual({ core: [3, 0, 0], preRelease: ['beta', '1'] });
    expect(parseSemver('3.0.0+build.12')).toEqual({ core: [3, 0, 0], preRelease: [] });
    expect(parseSemver('nightly')).toBeNull();
    expect(parseSemver('3.0.')).toBeNull();
    expect(parseSemver('3.0.0-')).toBeNull();
    expect(parseSemver('3.0.0-beta..1')).toBeNull();
  });

  it('orders beta prereleases numerically and ranks stable above prerelease', () => {
    expect(isPreReleaseVersion('3.0.0-beta.1')).toBe(true);
    expect(isPreReleaseVersion('3.0.0')).toBe(false);

    expect(isNewerSemver('3.0.0-beta.2', '3.0.0-beta.1')).toBe(true);
    expect(isNewerSemver('3.0.0-beta.10', '3.0.0-beta.2')).toBe(true);
    expect(isNewerSemver('3.0.0-beta.2', '3.0.0-beta.10')).toBe(false);
    expect(isNewerSemver('3.0.0-rc.1', '3.0.0-beta.9')).toBe(true);
    expect(isNewerSemver('3.0.0', '3.0.0-beta.2')).toBe(true);
    expect(isNewerSemver('3.0.0-beta.2', '3.0.0')).toBe(false);
    expect(isNewerSemver('3.0.0-beta.1', '2.2.0')).toBe(true);
    expect(compareSemver('3.0', '3.0.0')).toBe(0);
    expect(compareSemver('3.0.0-beta.1', '3.0.0-beta.1')).toBe(0);
  });

  it('selects the right GitHub Releases API endpoint per channel', () => {
    expect(releaseApiUrl(false)).toBe(GRIFFIN_LATEST_RELEASE_API);
    expect(releaseApiUrl(true)).toBe(GRIFFIN_BETA_RELEASES_API);
    expect(GRIFFIN_LATEST_RELEASE_API).toBe('https://api.github.com/repos/Daechil/Griffin-Desktop/releases/latest');
    expect(GRIFFIN_BETA_RELEASES_API).toBe('https://api.github.com/repos/Daechil/Griffin-Desktop/releases?per_page=15');
  });

  it('allows only HTTPS downloads from Daechil/Griffin-Desktop releases and GitHub asset CDNs', () => {
    expect(
      isAllowedDownloadUrl(
        'https://github.com/Daechil/Griffin-Desktop/releases/download/v3.0.0-beta.1/Griffin-3.0.0-beta.1-windows-x64-setup.exe',
      ),
    ).toBe(true);
    expect(isAllowedDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/file.exe')).toBe(true);
    expect(isAllowedDownloadUrl('https://release-assets.githubusercontent.com/file.exe')).toBe(true);
    expect(isAllowedDownloadUrl('https://github.com/TeamBitChord/BitChord-PC/releases/download/v1.12/a.exe')).toBe(false);
    expect(isAllowedDownloadUrl('http://github.com/Daechil/Griffin-Desktop/releases/download/v3.0.0/a.exe')).toBe(false);
    expect(isAllowedDownloadUrl('https://evil.example.com/Griffin-3.0.0-windows-x64-setup.exe')).toBe(false);
    expect(isAllowedDownloadUrl('https://user@github.com/Daechil/Griffin-Desktop/releases/download/v3.0.0/a.exe')).toBe(false);
    // Hardening: reject subdomain/userinfo/port/encoded path traversal bypass tricks.
    expect(isAllowedDownloadUrl('https://github.com.evil.com/Daechil/Griffin-Desktop/releases/download/v3.0.0/a.exe')).toBe(false);
    expect(isAllowedDownloadUrl('https://github.com@evil.com/Daechil/Griffin-Desktop/releases/download/v3.0.0/a.exe')).toBe(false);
    expect(isAllowedDownloadUrl('https://objects.githubusercontent.com.evil.com/file.exe')).toBe(false);
    expect(isAllowedDownloadUrl('https://github.com:8443/Daechil/Griffin-Desktop/releases/download/v3.0.0/a.exe')).toBe(false);
    expect(
      isAllowedDownloadUrl(
        'https://github.com/Daechil/Griffin-Desktop/releases/%2e%2e/%2e%2e/evil/repo/releases/download/v1/a.exe',
      ),
    ).toBe(false);
    expect(
      isAllowedDownloadUrl(
        'https://github.com/Daechil/Griffin-Desktop/releases/..%2f..%2fevil/repo/releases/a.exe',
      ),
    ).toBe(false);
  });
});
