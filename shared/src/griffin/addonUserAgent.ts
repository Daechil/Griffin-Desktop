import { GRIFFIN_BRAND } from './brand';

/**
 * Sanitizes an optional per-addon custom User-Agent value.
 * Trims whitespace and prevents CR/LF header injection or control characters.
 * Returns `undefined` when empty so callers fall back to the default Griffin User-Agent.
 */
export function sanitizeUserAgent(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const firstLine = raw.split(/[\r\n]/, 1)[0] ?? '';
  const cleaned = firstLine.replace(/[\u0000-\u001f\u007f]+/g, '').trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

/** Default Griffin desktop User-Agent sent to addon servers when no custom UA is configured. */
export function defaultGriffinUserAgent(version: string, platform: string): string {
  return `${GRIFFIN_BRAND.appName}/v${version} (desktop; ${platform})`;
}

/**
 * Builds sanitized HTTP headers for an addon request, applying a custom per-addon
 * User-Agent when configured and otherwise preserving the default Griffin User-Agent.
 */
export function resolveAddonRequestHeaders(
  defaultUserAgent: string,
  extraHeaders?: Record<string, string>,
  customUserAgent?: string | null,
): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  let headerUa: string | undefined;
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (key.toLowerCase() === 'user-agent') {
        headerUa = value;
      } else {
        headers[key] = value;
      }
    }
  }
  headers['User-Agent'] = sanitizeUserAgent(customUserAgent) ?? sanitizeUserAgent(headerUa) ?? defaultUserAgent;
  return headers;
}
