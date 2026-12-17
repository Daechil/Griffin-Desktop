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
 * Parses a SemVer string (`v3.0.0-beta.1`, `1.12`, `3.0.0+build.5`) into numeric core
 * segments and optional dot-separated prerelease identifiers. Returns null if malformed.
 */
export function parseSemver(raw: string): GriffinParsedVersion | null {
  const trimmed = raw.trim().replace(/^v/i, '').split('+', 1)[0] ?? '';
  if (!trimmed) return null;
  const dash = trimmed.indexOf('-');
  const base = dash >= 0 ? trimmed.slice(0, dash) : trimmed;
  const coreSegments = base.split('.');
  if (coreSegments.length === 0) return null;
  const core: number[] = [];
  for (const segment of coreSegments) {
    if (!segment || !/^\d+$/.test(segment)) return null;
    const n = Number(segment);
    if (!Number.isSafeInteger(n)) return null;
    core.push(n);
  }
  if (dash < 0) return { core, preRelease: [] };
  const suffix = trimmed.slice(dash + 1);
  if (!suffix) return null;
  const preRelease = suffix.split('.');
  if (preRelease.some((id) => id.length === 0)) return null;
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

/**
 * Windows NSIS asset patterns in preference order:
 * 1. `-windows-x64-setup.exe` (Griffin v2 `DesktopUpdateChecker.kt` compatible name, and v3 default)
 * 2. `-win-x64.exe` (upstream BitChord-PC electron-builder naming fallback)
 */
export const GRIFFIN_WINDOWS_NSIS_PATTERNS: readonly RegExp[] = [
  /-windows-x64-setup\.exe$/i,
  /-win-x64\.exe$/i,
];

/**
 * Allows HTTPS downloads only from `Daechil/Griffin-Desktop` releases or GitHub's
 * release asset CDN hosts (matching v2 `DesktopUpdateChecker.isAllowedDownloadUrl`).
 */
export function isAllowedDownloadUrl(rawUrl: string): boolean {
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
  return host === 'objects.githubusercontent.com' || host === 'release-assets.githubusercontent.com';
}
