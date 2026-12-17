/**
 * What an update check reads from GitHub, kept free of Electron so it can be
 * tested on its own: which release is newer than the running app, and which
 * of its installers this machine takes. updates.ts does the fetching,
 * downloading and installing.
 *
 * Releases come from this repository only (TeamBitChord/BitChord-PC): the
 * Android app's releases in kushagrasinghx/BitChord carry their own
 * version numbers and never a desktop installer to update to.
 */

import {
  GRIFFIN_BETA_RELEASES_API,
  GRIFFIN_LATEST_RELEASE_API,
  GRIFFIN_LATEST_RELEASE_PAGE,
  GRIFFIN_RELEASES_PAGE,
  GRIFFIN_UPDATE_REPO,
  GRIFFIN_WINDOWS_NSIS_PATTERNS,
  isAllowedDownloadUrl,
  isNewerSemver,
  isPreReleaseVersion,
  releaseApiUrl,
  type GriffinReleaseOptions,
} from './griffin/updateSemver';

// GRIFFIN: check Daechil/Griffin-Desktop releases (stable + optional beta channel).
export const UPDATE_REPO = GRIFFIN_UPDATE_REPO;
export const LATEST_RELEASE_API = GRIFFIN_LATEST_RELEASE_API;
export const BETA_RELEASES_API = GRIFFIN_BETA_RELEASES_API;
export const RELEASES_PAGE = GRIFFIN_LATEST_RELEASE_PAGE;
export const ALL_RELEASES_PAGE = GRIFFIN_RELEASES_PAGE;
export { isAllowedDownloadUrl, isPreReleaseVersion, releaseApiUrl, type GriffinReleaseOptions };

/** The installer this machine takes from a release. */
export interface UpdateAsset {
  name: string;
  url: string;
  size: number | null;
  /** SHA-256 GitHub published for the file, without the `sha256:` prefix. */
  sha256: string | null;
}

/** How this copy of the app was installed, which decides the installer it takes. */
export type InstallKind = 'nsis' | 'dmg' | 'appimage' | 'deb';

export interface AvailableUpdate {
  /** The release's tag without its `v`, as GitHub shows it: `1.12`. */
  version: string;
  releaseUrl: string;
  /** The release's Markdown body, shown as "What's new". */
  notes: string | null;
  /** Null when the release has no installer for this machine: the dialog sends the user to the release page. */
  asset: UpdateAsset | null;
  /** True for prerelease tags (e.g. `3.0.0-beta.2`) or GitHub prereleases. */
  isPreRelease?: boolean;
}

/**
 * Whether [latest] is newer than [current] under SemVer 2.0.0 rules (core numbers
 * plus optional prerelease identifiers, e.g. `3.0.0-beta.1` < `3.0.0-beta.2` < `3.0.0`).
 */
export function isNewer(latest: string, current: string): boolean {
  // GRIFFIN: full SemVer 2.0.0 comparison (matching Compose v2 DesktopUpdateChecker.kt).
  return isNewerSemver(latest, current);
}

/** The release asset names CI writes (electron-builder.yml's artifactName), per install kind and CPU. */
function assetPatterns(kind: InstallKind, arch: string): RegExp[] {
  switch (kind) {
    case 'nsis':
      // GRIFFIN: prefer v2-compatible `-windows-x64-setup.exe`, fallback to upstream `-win-x64.exe`.
      return [...GRIFFIN_WINDOWS_NSIS_PATTERNS];
    case 'dmg':
      // Apple silicon takes its own build first, and runs the Intel one under Rosetta.
      return arch === 'arm64' ? [/-mac-arm64\.dmg$/i, /-mac-x64\.dmg$/i] : [/-mac-x64\.dmg$/i];
    case 'appimage':
      return arch === 'x64' ? [/-linux-x86_64\.AppImage$/i] : [];
    case 'deb':
      return arch === 'x64' ? [/-linux-amd64\.deb$/i] : [];
  }
}

/** This machine's installer among a release's assets, or null. */
export function pickAsset(assets: unknown, kind: InstallKind, arch: string): UpdateAsset | null {
  if (!Array.isArray(assets)) return null;
  const uploaded = assets.flatMap((raw): UpdateAsset[] => {
    if (!raw || typeof raw !== 'object') return [];
    const asset = raw as Record<string, unknown>;
    if (typeof asset.name !== 'string' || typeof asset.browser_download_url !== 'string') return [];
    if (
      !asset.name ||
      asset.name !== asset.name.trim() ||
      asset.name.includes('/') ||
      asset.name.includes('\\') ||
      asset.name.includes('\0') ||
      asset.name.includes('..')
    ) {
      return [];
    }
    if (asset.state !== undefined && asset.state !== 'uploaded') return [];
    const digest = typeof asset.digest === 'string' ? asset.digest.replace(/^sha256:/, '') : null;
    return [
      {
        name: asset.name,
        url: asset.browser_download_url,
        size: typeof asset.size === 'number' ? asset.size : null,
        sha256: digest && /^[0-9a-f]{64}$/i.test(digest) ? digest.toLowerCase() : null,
      },
    ];
  });
  for (const pattern of assetPatterns(kind, arch)) {
    const match = uploaded.find((asset) => pattern.test(asset.name));
    if (match) return match;
  }
  return null;
}

/**
 * The update [release] offers this app, or null when it isn't newer than
 * [currentVersion] or isn't eligible for the selected channel.
 */
export function readRelease(
  release: unknown,
  currentVersion: string,
  kind: InstallKind,
  arch: string,
  options?: GriffinReleaseOptions,
): AvailableUpdate | null {
  if (!release || typeof release !== 'object') return null;
  const r = release as Record<string, unknown>;
  if (r.draft === true) return null;
  if (typeof r.tag_name !== 'string' || typeof r.html_url !== 'string') return null;
  const version = r.tag_name.trim().replace(/^v/i, '');
  const isPreRelease = r.prerelease === true || isPreReleaseVersion(version);
  if (!options?.includeBeta && isPreRelease) return null;
  if (!/^\d/.test(version) || !isNewer(version, currentVersion)) return null;
  return {
    version,
    releaseUrl: r.html_url,
    notes: typeof r.body === 'string' && r.body.trim() ? r.body : null,
    asset: pickAsset(r.assets, kind, arch),
    isPreRelease,
  };
}

/**
 * Picks the newest eligible update from either a single release (`/releases/latest`)
 * or a list of releases (`/releases?per_page=15` on the beta channel).
 */
export function readReleases(
  payload: unknown,
  currentVersion: string,
  kind: InstallKind,
  arch: string,
  options?: GriffinReleaseOptions,
): AvailableUpdate | null {
  if (!Array.isArray(payload)) return readRelease(payload, currentVersion, kind, arch, options);
  const candidates = payload
    .map((entry) => readRelease(entry, currentVersion, kind, arch, options))
    .filter((entry): entry is AvailableUpdate => entry !== null);
  if (candidates.length === 0) return null;
  const withAsset = candidates.filter((entry) => entry.asset !== null);
  const pool = withAsset.length > 0 ? withAsset : candidates;
  return pool.reduce((best, next) => (isNewer(next.version, best.version) ? next : best));
}
