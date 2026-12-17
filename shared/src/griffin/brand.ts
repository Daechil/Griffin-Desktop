/**
 * Central Griffin Desktop branding, repository, paths and feature-default constants.
 * Kept isolated under `shared/src/griffin/` so upstream BitChord-PC merges stay small.
 */
export const GRIFFIN_BRAND = {
  appName: 'Griffin',
  desktopName: 'Griffin Desktop',
  appId: 'kr.daechil.griffin.desktop',
  executableName: 'griffin',
  githubRepo: 'Daechil/Griffin-Desktop',
  githubRepoUrl: 'https://github.com/Daechil/Griffin-Desktop',
  githubReleasesUrl: 'https://github.com/Daechil/Griffin-Desktop/releases',
  githubLatestReleaseUrl: 'https://github.com/Daechil/Griffin-Desktop/releases/latest',
  githubContributorsUrl: 'https://github.com/Daechil/Griffin-Desktop/graphs/contributors',
  githubLicenseUrl: 'https://github.com/Daechil/Griffin-Desktop/blob/main/LICENSE',
  androidRepoUrl: 'https://github.com/Daechil/Griffin',
  androidReleasesUrl: 'https://github.com/Daechil/Griffin/releases/latest',
  upstreamRepoUrl: 'https://github.com/TeamBitChord/BitChord-PC',
  upstreamName: 'BitChord-PC',
  defaultPartyServer: 'https://griffin-music.party',
  inviteOrigin: 'https://griffin-music.party',
  musicDirName: 'Griffin',
  musicDevDirName: 'Griffin-Dev',
  /** Legacy Griffin Compose v2 MSI upgradeUuid (`desktopApp/build.gradle.kts:783`). */
  legacyMsiUpgradeCode: '{ad1992be-6e7e-40a5-9896-61f3ebc62b19}',
  /** Live presence ping (`/api/presence`) stays off by default until server policy is decided. */
  livePresenceEnabled: false,
} as const;
