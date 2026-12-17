/**
 * Griffin Desktop updater helpers: SemVer 2.0.0 comparison (matching Compose v2
 * `DesktopUpdateChecker.kt`), stable/beta channel release selection, v2→v3
 * Windows installer filename compatibility, and download host validation.
 *
 * Kept free of Electron imports so it can be tested directly under Vitest.
 */
import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';

export const GRIFFIN_UPDATE_REPO = GRIFFIN_BRAND.githubRepo;
export const GRIFFIN_RELEASES_API = `https://api.github.com/repos/${GRIFFIN_UPDATE_REPO}/releases`;
export const GRIFFIN_LATEST_RELEASE_API = `${GRIFFIN_RELEASES_API}/latest`;
export const GRIFFIN_BETA_RELEASES_API = `${GRIFFIN_RELEASES_API}?per_page=15`;
export const GRIFFIN_RELEASES_PAGE = GRIFFIN_BRAND.githubReleasesUrl;
export const GRIFFIN_LATEST_RELEASE_PAGE = GRIFFIN_BRAND.githubLatestReleaseUrl;

export interface GriffinParsedVersion {
  core: number[];
  preRelease: string[];
}

export interface GriffinReleaseOptions {
  /** When true, prereleases (e.g. `3.0.0-beta.2`) are eligible alongside stable releases. */
  includeBeta?: boolean;
}

/**
 * Parses a SemVer 2.0.0 string (`v3.0.0-beta.1`, `1.12`, `3.0.0+build.5`) into numeric core
 * segments and optional dot-separated prerelease identifiers. Returns null if malformed
 * (rejects leading zeros, <2 or >3 core parts, invalid prerelease/build identifiers).
 * When `requireThreePartCore` is true, enforces strict 3-part SemVer (`major.minor.patch`).
 */
export function parseSemver(
  raw: string,
  options?: { requireThreePartCore?: boolean },
): GriffinParsedVersion | null {
  const input = raw.trim();
  if (!input) return null;
  const withoutV = input.startsWith('v') || input.startsWith('V') ? input.slice(1) : input;
  if (!withoutV) return null;

  // Validate optional SemVer 2.0.0 build metadata (+...)
  const plusIdx = withoutV.indexOf('+');
  let main = withoutV;
  if (plusIdx >= 0) {
    if (withoutV.indexOf('+', plusIdx + 1) >= 0) return null;
    const buildMeta = withoutV.slice(plusIdx + 1);
    if (!buildMeta) return null;
    const buildIds = buildMeta.split('.');
    if (buildIds.some((id) => !/^[0-9A-Za-z-]+$/.test(id))) return null;
    main = withoutV.slice(0, plusIdx);
  }
  if (!main) return null;

  const dash = main.indexOf('-');
  const base = dash >= 0 ? main.slice(0, dash) : main;
  const coreSegments = base.split('.');
  if (options?.requireThreePartCore) {
    if (coreSegments.length !== 3) return null;
  } else if (coreSegments.length < 2 || coreSegments.length > 3) {
    return null;
  }
  const core: number[] = [];
  for (const segment of coreSegments) {
    // SemVer 2.0.0 §2: numeric core identifiers must not contain leading zeroes.
    if (!/^(?:0|[1-9]\d*)$/.test(segment)) return null;
    const n = Number(segment);
    if (!Number.isSafeInteger(n)) return null;
    core.push(n);
  }
  if (dash < 0) return { core, preRelease: [] };

  const suffix = main.slice(dash + 1);
  if (!suffix) return null;
  const preRelease = suffix.split('.');
  for (const id of preRelease) {
    // SemVer 2.0.0 §9: ASCII alphanumerics and hyphens only; numeric IDs must not have leading zeroes.
    if (!/^[0-9A-Za-z-]+$/.test(id)) return null;
    if (/^\d+$/.test(id) && id.length > 1 && id.startsWith('0')) return null;
  }
  return { core, preRelease };
}

export function isPreReleaseVersion(raw: string): boolean {
  const parsed = parseSemver(raw);
  return parsed !== null && parsed.preRelease.length > 0;
}

function comparePreRelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  // SemVer 2.0.0 §11.3: stable beats any prerelease of the same core version.
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (left === right) continue;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) {
      const diff = BigInt(left) - BigInt(right);
      if (diff !== 0n) return diff > 0n ? 1 : -1;
    } else if (leftNumeric) {
      // SemVer 2.0.0 §11.4.3: numeric identifiers have lower precedence than non-numeric.
      return -1;
    } else if (rightNumeric) {
      return 1;
    } else {
      return left < right ? -1 : 1;
    }
  }
  // SemVer 2.0.0 §11.4.4: a larger set of prerelease fields has higher precedence.
  return Math.sign(a.length - b.length);
}

/**
 * Compares two SemVer strings. Returns >0 if `a > b`, <0 if `a < b`, 0 if equal,
 * or null if either string is malformed.
 */
export function compareSemver(a: string, b: string): number | null {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return null;
  const len = Math.max(left.core.length, right.core.length);
  for (let i = 0; i < len; i++) {
    const lv = left.core[i] ?? 0;
    const rv = right.core[i] ?? 0;
    if (lv !== rv) return lv > rv ? 1 : -1;
  }
  return comparePreRelease(left.preRelease, right.preRelease);
}

/** True when `latest` is strictly newer than `current` under SemVer 2.0.0 rules. */
export function isNewerSemver(latest: string, current: string): boolean {
  const cmp = compareSemver(latest, current);
  return cmp !== null && cmp > 0;
}

/** GitHub Releases API URL for the selected channel. */
export function releaseApiUrl(includeBeta: boolean): string {
  return includeBeta ? GRIFFIN_BETA_RELEASES_API : GRIFFIN_LATEST_RELEASE_API;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const PRODUCT_PREFIX_PATTERN = escapeRegExp(GRIFFIN_BRAND.appName);
const SEMVER_FILENAME_PATTERN =
  '(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:\\.(?:0|[1-9]\\d*))?(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';

/**
 * Windows NSIS asset patterns in preference order, bound to the Griffin product prefix,
 * valid SemVer (or exact release version), and target architecture:
 * 1. `-windows-<arch>-setup.exe` (Griffin v2 `DesktopUpdateChecker.kt` compatible name, and v3 default)
 * 2. `-win-<arch>.exe` (upstream BitChord-PC electron-builder naming fallback)
 */
export function windowsNsisAssetPatterns(arch: string, expectedVersion?: string): RegExp[] {
  const ver = expectedVersion ? escapeRegExp(expectedVersion) : SEMVER_FILENAME_PATTERN;
  const arches = arch === 'arm64' ? ['arm64', 'x64'] : arch === 'x64' ? ['x64'] : [];
  const out: RegExp[] = [];
  for (const targetArch of arches) {
    out.push(new RegExp(`^${PRODUCT_PREFIX_PATTERN}-${ver}-windows-${targetArch}-setup\\.exe$`, 'i'));
    out.push(new RegExp(`^${PRODUCT_PREFIX_PATTERN}-${ver}-win-${targetArch}\\.exe$`, 'i'));
  }
  return out;
}

export const GRIFFIN_WINDOWS_NSIS_PATTERNS: readonly RegExp[] = windowsNsisAssetPatterns('x64');

/** Builds strict product + version + architecture asset filename patterns for any desktop installer kind. */
export function buildAssetNamePatterns(
  kind: 'nsis' | 'dmg' | 'appimage' | 'deb',
  arch: string,
  expectedVersion?: string,
): RegExp[] {
  if (kind === 'nsis') return windowsNsisAssetPatterns(arch, expectedVersion);
  const ver = expectedVersion ? escapeRegExp(expectedVersion) : SEMVER_FILENAME_PATTERN;
  const prefix = `^${PRODUCT_PREFIX_PATTERN}-${ver}`;
  switch (kind) {
    case 'dmg':
      return arch === 'arm64'
        ? [new RegExp(`${prefix}-mac-arm64\\.dmg$`, 'i'), new RegExp(`${prefix}-mac-x64\\.dmg$`, 'i')]
        : arch === 'x64'
          ? [new RegExp(`${prefix}-mac-x64\\.dmg$`, 'i')]
          : [];
    case 'appimage':
      return arch === 'x64' ? [new RegExp(`${prefix}-linux-x86_64\\.AppImage$`, 'i')] : [];
    case 'deb':
      return arch === 'x64' ? [new RegExp(`${prefix}-linux-amd64\\.deb$`, 'i')] : [];
  }
}

/** True when an asset carries both a positive integer byte size and a valid 64-hex SHA-256 digest. */
export function hasVerifiedAssetIntegrity(
  asset: { size: number | null; sha256: string | null } | null | undefined,
): asset is { size: number; sha256: string } {
  return Boolean(
    asset &&
      typeof asset.size === 'number' &&
      Number.isSafeInteger(asset.size) &&
      asset.size > 0 &&
      typeof asset.sha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(asset.sha256),
  );
}

/**
 * Verifies that an initial release asset URL is served directly from `github.com` and binds
 * strictly to `Daechil/Griffin-Desktop/releases/download/<tag>/<assetName>`.
 * GitHub Asset CDN hosts are ONLY accepted on redirects during download, never as initial URLs (B5).
 */
export function isAssetUrlBoundToRelease(rawUrl: string, assetName: string, expectedTag?: string): boolean {
  if (!isAllowedDownloadUrl(rawUrl, { allowCdn: false })) return false;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (host !== 'github.com') return false;

  const segments = url.pathname.split('/').filter(Boolean);
  // Expected: [owner, repo, 'releases', 'download', tag, filename]
  if (segments.length !== 6) return false;
  const decoded = segments.map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return '';
    }
  });
  if (decoded.some((s) => !s)) return false;
  const [owner, repo, releasesLiteral, downloadLiteral, tagSeg, fileSeg] = decoded;
  if (`${owner}/${repo}`.toLowerCase() !== GRIFFIN_UPDATE_REPO.toLowerCase()) return false;
  if (releasesLiteral !== 'releases' || downloadLiteral !== 'download') return false;
  if (expectedTag && tagSeg !== expectedTag) return false;
  if (fileSeg !== assetName) return false;
  return true;
}

/**
 * Allows HTTPS downloads only from `Daechil/Griffin-Desktop` releases or (when `allowCdn` is true,
 * for redirects only) GitHub's release asset CDN hosts.
 */
export function isAllowedDownloadUrl(rawUrl: string, options?: { allowCdn?: boolean }): boolean {
  const allowCdn = options?.allowCdn ?? true;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  if (host === 'github.com') {
    const rawPath = url.pathname;
    if (rawPath.includes('\\')) return false;
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      return false;
    }
    if (decodedPath.includes('\\') || decodedPath.includes('\0')) return false;
    const rawSegments = rawPath.split('/');
    for (const seg of rawSegments) {
      let decodedSeg: string;
      try {
        decodedSeg = decodeURIComponent(seg);
      } catch {
        return false;
      }
      if (decodedSeg === '..' || decodedSeg.includes('/') || decodedSeg.includes('\\')) return false;
    }
    return decodedPath.toLowerCase().startsWith(`/${GRIFFIN_UPDATE_REPO.toLowerCase()}/releases/`);
  }
  if (!allowCdn) return false;
  return host === 'objects.githubusercontent.com' || host === 'release-assets.githubusercontent.com';
}
