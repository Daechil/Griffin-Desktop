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
  buildAssetNamePatterns,
  hasVerifiedAssetIntegrity,
  isAllowedDownloadUrl,
  isAssetUrlBoundToRelease,
  isNewerSemver,
  isPreReleaseVersion,
  parseSemver,
  releaseApiUrl,
  type GriffinReleaseOptions,
} from './griffin/updateSemver';

// GRIFFIN: check Daechil/Griffin-Desktop releases (stable + optional beta channel).
export const UPDATE_REPO = GRIFFIN_UPDATE_REPO;
export const LATEST_RELEASE_API = GRIFFIN_LATEST_RELEASE_API;
export const BETA_RELEASES_API = GRIFFIN_BETA_RELEASES_API;
export const RELEASES_PAGE = GRIFFIN_LATEST_RELEASE_PAGE;
export const ALL_RELEASES_PAGE = GRIFFIN_RELEASES_PAGE;
export {
  hasVerifiedAssetIntegrity,
  isAllowedDownloadUrl,
  isPreReleaseVersion,
  releaseApiUrl,
  type GriffinReleaseOptions,
};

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

/** The release asset names CI writes (electron-builder.yml's artifactName), bound to product, version, and CPU. */
function assetPatterns(kind: InstallKind, arch: string, expectedVersion?: string): RegExp[] {
  // GRIFFIN: bind filename strictly to Griffin product prefix, release version, and target arch (P2-3).
  return buildAssetNamePatterns(kind, arch, expectedVersion);
}

/** This machine's installer among a release's assets, or null. */
export function pickAsset(
  assets: unknown,
  kind: InstallKind,
  arch: string,
  expectedVersion?: string,
  expectedTag?: string,
): UpdateAsset | null {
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
    // GRIFFIN: verify asset URL belongs to allowed host & matches release tag/filename (P2-3).
    if (!isAssetUrlBoundToRelease(asset.browser_download_url, asset.name, expectedTag)) return [];
    const digest = typeof asset.digest === 'string' ? asset.digest.trim().replace(/^sha256:/i, '') : null;
    const size =
      typeof asset.size === 'number' && Number.isSafeInteger(asset.size) && asset.size > 0 ? asset.size : null;
    return [
      {
        name: asset.name,
        url: asset.browser_download_url,
        size,
        sha256: digest && /^[0-9a-f]{64}$/i.test(digest) ? digest.toLowerCase() : null,
      },
    ];
  });
  for (const pattern of assetPatterns(kind, arch, expectedVersion)) {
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
  const tagName = r.tag_name.trim();
  // GRIFFIN: enforce strict 3-part SemVer (major.minor.patch) on release tags (B5).
  const parsed = parseSemver(tagName, { requireThreePartCore: true });
  if (!parsed) return null;
  const version = tagName.replace(/^v/i, '');
  const isPreRelease = r.prerelease === true || parsed.preRelease.length > 0;
  if (!options?.includeBeta && isPreRelease) return null;
  if (!isNewer(version, currentVersion)) return null;
  if (!isAllowedDownloadUrl(r.html_url, { allowCdn: false })) return null;
  // GRIFFIN: bind asset strictly to release version/tag and require positive size + 64-hex SHA-256 for auto-install (P2-3).
  const candidateAsset = pickAsset(r.assets, kind, arch, version, tagName);
  const verifiedAsset = hasVerifiedAssetIntegrity(candidateAsset) ? candidateAsset : null;
  return {
    version,
    releaseUrl: r.html_url,
    notes: typeof r.body === 'string' && r.body.trim() ? r.body : null,
    asset: verifiedAsset,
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
