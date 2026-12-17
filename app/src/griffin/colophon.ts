import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';

/**
 * Griffin Desktop colophon / About links and GPLv3 + upstream modification notice
 * shown in Settings footer (`app/src/pages/SettingsPage.tsx`).
 */
export const GRIFFIN_COLOPHON_TITLE = GRIFFIN_BRAND.desktopName;

export const GRIFFIN_COLOPHON_LINKS = [
  { label: 'GitHub', href: GRIFFIN_BRAND.githubRepoUrl },
  { label: 'Android', href: GRIFFIN_BRAND.androidRepoUrl },
  { label: 'Upstream (BitChord-PC)', href: GRIFFIN_BRAND.upstreamRepoUrl },
  { label: 'License (GPLv3)', href: GRIFFIN_BRAND.githubLicenseUrl },
] as const;

export const GRIFFIN_COLOPHON_NOTICE =
  'Unofficial Korean fork modified from BitChord-PC · Licensed under GPLv3';
