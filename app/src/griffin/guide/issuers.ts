import { desktop } from '@/desktop';

/** Where each provider issues keys: their own pages, opened in the default browser. */
export const ISSUER_URLS = {
  gemini: 'https://aistudio.google.com/apikey',
  claudeBilling: 'https://platform.claude.com/settings/billing',
  claudeKeys: 'https://platform.claude.com/settings/keys',
} as const;

/** Opens [url] in the default browser if it is https, and says whether it did. */
export function openHttps(url: string): boolean {
  try {
    if (new URL(url).protocol !== 'https:') return false;
  } catch {
    return false;
  }
  if (desktop?.openExternal) desktop.openExternal(url);
  else window.open(url, '_blank', 'noopener,noreferrer');
  return true;
}
