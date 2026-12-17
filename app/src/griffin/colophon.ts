import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';
import { t, type I18nKey } from '@/i18n';

/**
 * Griffin Desktop colophon / About links and GPLv3 + upstream modification notice
 * shown in Settings footer (`app/src/pages/SettingsPage.tsx`).
 */
export const GRIFFIN_COLOPHON_TITLE = GRIFFIN_BRAND.desktopName;

export interface ColophonLink {
  label?: string;
  labelKey?: I18nKey;
  href: string;
}

export const GRIFFIN_COLOPHON_LINKS: readonly ColophonLink[] = [
  { label: 'GitHub', href: GRIFFIN_BRAND.githubRepoUrl },
  { label: 'Android', href: GRIFFIN_BRAND.androidRepoUrl },
  { labelKey: 'colophon.upstream', href: GRIFFIN_BRAND.upstreamRepoUrl },
  { labelKey: 'colophon.license', href: GRIFFIN_BRAND.githubLicenseUrl },
] as const;

export function getColophonLinkLabel(link: ColophonLink): string {
  return link.labelKey ? t(link.labelKey) : (link.label ?? '');
}

export function getColophonNotice(): string {
  return t('colophon.notice');
}

export const GRIFFIN_COLOPHON_NOTICE =
  'Unofficial Korean fork modified from BitChord-PC · Licensed under GPLv3';
