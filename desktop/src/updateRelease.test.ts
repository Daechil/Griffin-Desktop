import { describe, expect, it } from 'vitest';
import {
  BETA_RELEASES_API,
  LATEST_RELEASE_API,
  isNewer,
  pickAsset,
  readRelease,
  readReleases,
} from './updateRelease';

const asset = (name: string, extra: Record<string, unknown> = {}, tag = 'v3.0.0') => ({
  name,
  browser_download_url: `https://github.com/Daechil/Griffin-Desktop/releases/download/${tag}/${name}`,
  state: 'uploaded',
  size: 100,
  digest: `sha256:${'a'.repeat(64)}`,
  ...extra,
});

const ASSETS = [
  asset('Griffin-3.0.0-windows-x64-setup.exe'),
  asset('Griffin-3.0.0-mac-arm64.dmg'),
  asset('Griffin-3.0.0-mac-x64.dmg'),
  asset('Griffin-3.0.0-linux-x86_64.AppImage'),
  asset('Griffin-3.0.0-linux-amd64.deb'),
  asset('SHA256SUMS'),
];

const release = (extra: Record<string, unknown> = {}) => ({
  tag_name: 'v3.0.0',
  html_url: 'https://github.com/Daechil/Griffin-Desktop/releases/tag/v3.0.0',
  body: '## What’s new\n- Updates',
  draft: false,
  prerelease: false,
  assets: ASSETS,
  ...extra,
});

describe('updateRelease', () => {
  it('reads releases from the Daechil/Griffin-Desktop repository only', () => {
    expect(LATEST_RELEASE_API).toBe('https://api.github.com/repos/Daechil/Griffin-Desktop/releases/latest');
    expect(BETA_RELEASES_API).toBe('https://api.github.com/repos/Daechil/Griffin-Desktop/releases?per_page=15');
  });

  it('compares versions numerically, padding missing parts', () => {
    expect(isNewer('1.12', '1.11.0')).toBe(true);
    expect(isNewer('1.10', '1.9.0')).toBe(true);
    expect(isNewer('1.11', '1.11.0')).toBe(false);
    expect(isNewer('v1.11.1', '1.11.0')).toBe(true);
    expect(isNewer('1.10', '1.11.0')).toBe(false);
    expect(isNewer('3.0.0-beta.1', '2.2.0')).toBe(true);
  });

  it('compares SemVer beta prereleases accurately and ranks stable above prerelease', () => {
    expect(isNewer('1.12', '1.12.0-beta1')).toBe(true);
    expect(isNewer('1.12-beta2', '1.12.0')).toBe(false);
    expect(isNewer('3.0.0-beta.2', '3.0.0-beta.1')).toBe(true);
    expect(isNewer('3.0.0-beta.10', '3.0.0-beta.2')).toBe(true);
    expect(isNewer('3.0.0-beta.2', '3.0.0-beta.10')).toBe(false);
    expect(isNewer('3.0.0', '3.0.0-beta.10')).toBe(true);
    expect(isNewer('3.0.0-beta.10', '3.0.0')).toBe(false);
  });

  it("picks this machine's installer, supporting both v2→v3 -windows-x64-setup.exe and legacy -win-x64.exe", () => {
    expect(pickAsset(ASSETS, 'nsis', 'x64')?.name).toBe('Griffin-3.0.0-windows-x64-setup.exe');
    expect(pickAsset(ASSETS, 'nsis', 'arm64')?.name).toBe('Griffin-3.0.0-windows-x64-setup.exe');
    expect(pickAsset(ASSETS, 'dmg', 'arm64')?.name).toBe('Griffin-3.0.0-mac-arm64.dmg');
    expect(pickAsset(ASSETS, 'dmg', 'x64')?.name).toBe('Griffin-3.0.0-mac-x64.dmg');
    expect(pickAsset(ASSETS, 'appimage', 'x64')?.name).toBe('Griffin-3.0.0-linux-x86_64.AppImage');
    expect(pickAsset(ASSETS, 'deb', 'x64')?.name).toBe('Griffin-3.0.0-linux-amd64.deb');
    expect(pickAsset(ASSETS, 'deb', 'arm64')).toBeNull();

    // Prefers v2-compatible -windows-x64-setup.exe over -win-x64.exe when both exist, and falls back cleanly.
    const bothWin = [
      asset('Griffin-3.0.0-win-x64.exe'),
      asset('Griffin-3.0.0-windows-x64-setup.exe'),
    ];
    expect(pickAsset(bothWin, 'nsis', 'x64')?.name).toBe('Griffin-3.0.0-windows-x64-setup.exe');
    expect(pickAsset([asset('Griffin-3.0.0-win-x64.exe')], 'nsis', 'x64')?.name).toBe('Griffin-3.0.0-win-x64.exe');
    expect(pickAsset([asset('Griffin-3.0.0-beta.1-windows-x64-setup.exe')], 'nsis', 'x64')?.name).toBe(
      'Griffin-3.0.0-beta.1-windows-x64-setup.exe',
    );
    // Does not pick MSI or portable zip for NSIS updates.
    expect(pickAsset([asset('Griffin-2.2.0-windows-x64.msi'), asset('Griffin-3.0.0-windows-x64-portable.zip')], 'nsis', 'x64')).toBeNull();
    // Rejects path traversal or directory separators in release asset filenames.
    expect(pickAsset([asset('../Griffin-3.0.0-windows-x64-setup.exe')], 'nsis', 'x64')).toBeNull();
    expect(pickAsset([asset('sub/Griffin-3.0.0-windows-x64-setup.exe')], 'nsis', 'x64')).toBeNull();
    expect(pickAsset([asset('sub\\Griffin-3.0.0-windows-x64-setup.exe')], 'nsis', 'x64')).toBeNull();
  });

  it('lets Apple silicon fall back to the Intel build, but not the other way', () => {
    const intelOnly = ASSETS.filter((a) => !a.name.includes('arm64'));
    expect(pickAsset(intelOnly, 'dmg', 'arm64')?.name).toBe('Griffin-3.0.0-mac-x64.dmg');
    const armOnly = ASSETS.filter((a) => !a.name.includes('mac-x64'));
    expect(pickAsset(armOnly, 'dmg', 'x64')).toBeNull();
  });

  it('keeps the published digest and size, and skips assets still uploading', () => {
    expect(pickAsset(ASSETS, 'nsis', 'x64')).toMatchObject({ size: 100, sha256: 'a'.repeat(64) });
    expect(pickAsset([asset('Griffin-3.0.0-windows-x64-setup.exe', { digest: 'nonsense' })], 'nsis', 'x64')?.sha256).toBeNull();
    expect(pickAsset([asset('Griffin-3.0.0-windows-x64-setup.exe', { state: 'starter' })], 'nsis', 'x64')).toBeNull();
  });

  it('offers a newer release with its notes and installer', () => {
    expect(readRelease(release(), '2.2.0', 'nsis', 'x64')).toEqual({
      version: '3.0.0',
      releaseUrl: 'https://github.com/Daechil/Griffin-Desktop/releases/tag/v3.0.0',
      notes: '## What’s new\n- Updates',
      asset: expect.objectContaining({ name: 'Griffin-3.0.0-windows-x64-setup.exe' }),
      isPreRelease: false,
    });
  });

  it('offers nothing on stable channel for same/older, draft, prerelease tag or bad answer', () => {
    expect(readRelease(release(), '3.0.0', 'nsis', 'x64')).toBeNull();
    expect(readRelease(release({ tag_name: 'v2.2.0' }), '3.0.0', 'nsis', 'x64')).toBeNull();
    expect(readRelease(release({ draft: true }), '2.2.0', 'nsis', 'x64')).toBeNull();
    expect(readRelease(release({ prerelease: true }), '2.2.0', 'nsis', 'x64')).toBeNull();
    expect(readRelease(release({ tag_name: 'v3.0.0-beta.2', prerelease: false }), '3.0.0-beta.1', 'nsis', 'x64')).toBeNull();
    expect(readRelease(release({ tag_name: 'nightly' }), '2.2.0', 'nsis', 'x64')).toBeNull();
    expect(readRelease({ message: 'Not Found' }, '2.2.0', 'nsis', 'x64')).toBeNull();
    expect(readRelease(null, '2.2.0', 'nsis', 'x64')).toBeNull();
  });

  it('offers prereleases on beta channel and picks the newest eligible release from a list', () => {
    const beta1 = release({
      tag_name: 'v3.0.0-beta.1',
      html_url: 'https://github.com/Daechil/Griffin-Desktop/releases/tag/v3.0.0-beta.1',
      prerelease: true,
      assets: [asset('Griffin-3.0.0-beta.1-windows-x64-setup.exe', {}, 'v3.0.0-beta.1')],
    });
    const beta2 = release({
      tag_name: 'v3.0.0-beta.2',
      html_url: 'https://github.com/Daechil/Griffin-Desktop/releases/tag/v3.0.0-beta.2',
      prerelease: true,
      assets: [asset('Griffin-3.0.0-beta.2-windows-x64-setup.exe', {}, 'v3.0.0-beta.2')],
    });
    const beta10 = release({
      tag_name: 'v3.0.0-beta.10',
      html_url: 'https://github.com/Daechil/Griffin-Desktop/releases/tag/v3.0.0-beta.10',
      prerelease: true,
      assets: [asset('Griffin-3.0.0-beta.10-windows-x64-setup.exe', {}, 'v3.0.0-beta.10')],
    });
    const draftBeta11 = release({
      tag_name: 'v3.0.0-beta.11',
      draft: true,
      prerelease: true,
      assets: [asset('Griffin-3.0.0-beta.11-windows-x64-setup.exe', {}, 'v3.0.0-beta.11')],
    });

    const picked = readReleases([beta1, beta2, draftBeta11, beta10], '3.0.0-beta.1', 'nsis', 'x64', { includeBeta: true });
    expect(picked).toMatchObject({
      version: '3.0.0-beta.10',
      isPreRelease: true,
      asset: expect.objectContaining({ name: 'Griffin-3.0.0-beta.10-windows-x64-setup.exe' }),
    });

    // Stable 3.0.0 beats 3.0.0-beta.10 even on the beta channel.
    const stableOverBeta = readReleases([beta10, release()], '3.0.0-beta.10', 'nsis', 'x64', { includeBeta: true });
    expect(stableOverBeta).toMatchObject({ version: '3.0.0', isPreRelease: false });

    // Stable channel ignores prereleases in a list.
    expect(readReleases([beta1, beta2, beta10], '2.2.0', 'nsis', 'x64', { includeBeta: false })).toBeNull();
  });

  it('still offers a release without an installer for this machine, for its release page', () => {
    const update = readRelease(release({ assets: [] }), '2.2.0', 'nsis', 'x64');
    expect(update?.asset).toBeNull();
    expect(update?.releaseUrl).toContain('Daechil/Griffin-Desktop');
  });

  it('rejects wrong product/version/tag/arch assets and omits auto-install when size or sha256 is missing (P2-3)', () => {
    // Wrong product name or mismatched version is never selected
    expect(
      readRelease(
        release({ assets: [asset('BitChord-3.0.0-windows-x64-setup.exe')] }),
        '2.2.0',
        'nsis',
        'x64',
      )?.asset,
    ).toBeNull();
    expect(
      readRelease(
        release({ assets: [asset('Griffin-2.9.9-windows-x64-setup.exe')] }),
        '2.2.0',
        'nsis',
        'x64',
      )?.asset,
    ).toBeNull();
    // Asset download URL bound to another tag is rejected
    expect(
      readRelease(
        release({ assets: [asset('Griffin-3.0.0-windows-x64-setup.exe', {}, 'v2.9.9')] }),
        '2.2.0',
        'nsis',
        'x64',
      )?.asset,
    ).toBeNull();
    // Missing or invalid SHA-256 / non-positive size disables auto-install (asset: null)
    expect(
      readRelease(
        release({ assets: [asset('Griffin-3.0.0-windows-x64-setup.exe', { digest: undefined })] }),
        '2.2.0',
        'nsis',
        'x64',
      )?.asset,
    ).toBeNull();
    expect(
      readRelease(
        release({ assets: [asset('Griffin-3.0.0-windows-x64-setup.exe', { size: 0 })] }),
        '2.2.0',
        'nsis',
        'x64',
      )?.asset,
    ).toBeNull();
    // Malformed SemVer tags (leading zeros, 2-part, 4-part) are rejected for release tags (B5)
    expect(readRelease(release({ tag_name: 'v03.0.0' }), '2.2.0', 'nsis', 'x64')).toBeNull();
    expect(readRelease(release({ tag_name: 'v3.0.0-beta.01' }), '2.2.0', 'nsis', 'x64', { includeBeta: true })).toBeNull();
    expect(readRelease(release({ tag_name: 'v3.1' }), '2.2.0', 'nsis', 'x64')).toBeNull();
    expect(readRelease(release({ tag_name: 'v3.0.0.1' }), '2.2.0', 'nsis', 'x64')).toBeNull();
    // Initial asset URL on GitHub CDN is rejected (CDN is redirect-only, B5)
    expect(
      readRelease(
        release({
          assets: [
            asset('Griffin-3.0.0-windows-x64-setup.exe', {
              browser_download_url:
                'https://objects.githubusercontent.com/github-production-release-asset/Griffin-3.0.0-windows-x64-setup.exe',
            }),
          ],
        }),
        '2.2.0',
        'nsis',
        'x64',
      )?.asset,
    ).toBeNull();
  });
});
