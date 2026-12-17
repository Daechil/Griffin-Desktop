import { describe, expect, it } from 'vitest';
import {
  GRIFFIN_BETA_RELEASES_API,
  GRIFFIN_LATEST_RELEASE_API,
  buildAssetNamePatterns,
  compareSemver,
  hasVerifiedAssetIntegrity,
  isAllowedDownloadUrl,
  isAssetUrlBoundToRelease,
  isNewerSemver,
  isPreReleaseVersion,
  parseSemver,
  releaseApiUrl,
} from './updateSemver';

describe('griffin updateSemver', () => {
  it('parses SemVer core and prerelease versions and rejects malformed inputs', () => {
    expect(parseSemver('v3.0.0-beta.1')).toEqual({ core: [3, 0, 0], preRelease: ['beta', '1'] });
    expect(parseSemver('3.0.0+build.12')).toEqual({ core: [3, 0, 0], preRelease: [] });
    expect(parseSemver('3.0.0-beta.0')).toEqual({ core: [3, 0, 0], preRelease: ['beta', '0'] });
    expect(parseSemver('nightly')).toBeNull();
    expect(parseSemver('3')).toBeNull();
    expect(parseSemver('1.2.3.4')).toBeNull();
    expect(parseSemver('01.2.3')).toBeNull();
    expect(parseSemver('3.00.0')).toBeNull();
    expect(parseSemver('3.0.0-beta.01')).toBeNull();
    expect(parseSemver('3.0.0-beta_1')).toBeNull();
    expect(parseSemver('3.0.0+')).toBeNull();
    expect(parseSemver('3.0.0+build..1')).toBeNull();
    expect(parseSemver('vv3.0.0')).toBeNull();
    expect(parseSemver('3.0.')).toBeNull();
    expect(parseSemver('3.0.0-')).toBeNull();
    expect(parseSemver('3.0.0-beta..1')).toBeNull();
  });

  it('binds asset filenames and URLs strictly to product, version, tag, arch, and integrity (P2-3)', () => {
    const x64 = buildAssetNamePatterns('nsis', 'x64', '3.0.0-beta.2');
    expect(x64.some((p) => p.test('Griffin-3.0.0-beta.2-windows-x64-setup.exe'))).toBe(true);
    expect(x64.some((p) => p.test('OtherApp-3.0.0-beta.2-windows-x64-setup.exe'))).toBe(false);
    expect(x64.some((p) => p.test('Griffin-3.0.0-beta.1-windows-x64-setup.exe'))).toBe(false);
    expect(buildAssetNamePatterns('nsis', 'ia32', '3.0.0')).toEqual([]);

    expect(
      isAssetUrlBoundToRelease(
        'https://github.com/Daechil/Griffin-Desktop/releases/download/v3.0.0-beta.2/Griffin-3.0.0-beta.2-windows-x64-setup.exe',
        'Griffin-3.0.0-beta.2-windows-x64-setup.exe',
        'v3.0.0-beta.2',
      ),
    ).toBe(true);
    expect(
      isAssetUrlBoundToRelease(
        'https://github.com/Daechil/Griffin-Desktop/releases/download/v3.0.0-beta.1/Griffin-3.0.0-beta.2-windows-x64-setup.exe',
        'Griffin-3.0.0-beta.2-windows-x64-setup.exe',
        'v3.0.0-beta.2',
      ),
    ).toBe(false);
    // B5: CDN hosts must NEVER be accepted as initial release asset URLs (redirect-only)
    expect(
      isAssetUrlBoundToRelease(
        'https://objects.githubusercontent.com/github-production-release-asset/Griffin-3.0.0-beta.2-windows-x64-setup.exe',
        'Griffin-3.0.0-beta.2-windows-x64-setup.exe',
        'v3.0.0-beta.2',
      ),
    ).toBe(false);
    expect(
      isAllowedDownloadUrl('https://objects.githubusercontent.com/file.exe', { allowCdn: false }),
    ).toBe(false);
    expect(
      isAllowedDownloadUrl('https://release-assets.githubusercontent.com/file.exe', { allowCdn: false }),
    ).toBe(false);
    // B5: strict 3-part SemVer option rejects 2-part tags while preserving 2-part compare compatibility
    expect(parseSemver('v3.1', { requireThreePartCore: true })).toBeNull();
    expect(parseSemver('v3.1.0', { requireThreePartCore: true })).toEqual({ core: [3, 1, 0], preRelease: [] });

    expect(hasVerifiedAssetIntegrity({ size: 1024, sha256: 'a'.repeat(64) })).toBe(true);
    expect(hasVerifiedAssetIntegrity({ size: 0, sha256: 'a'.repeat(64) })).toBe(false);
    expect(hasVerifiedAssetIntegrity({ size: -1, sha256: 'a'.repeat(64) })).toBe(false);
    expect(hasVerifiedAssetIntegrity({ size: 1024, sha256: null })).toBe(false);
    expect(hasVerifiedAssetIntegrity({ size: 1024, sha256: 'not-hex' })).toBe(false);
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
