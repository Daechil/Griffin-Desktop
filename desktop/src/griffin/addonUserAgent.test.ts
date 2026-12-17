import { describe, expect, it } from 'vitest';
import {
  defaultGriffinUserAgent,
  resolveAddonRequestHeaders,
  sanitizeUserAgent,
} from '@bitchord/shared/griffin/addonUserAgent';

describe('desktop per-addon User-Agent policy', () => {
  const defaultUa = defaultGriffinUserAgent('3.0.0-beta.1', 'win32');

  it('uses Griffin branding for default desktop addon User-Agent', () => {
    expect(defaultUa).toBe('Griffin/v3.0.0-beta.1 (desktop; win32)');
  });

  it('applies custom User-Agent when provided and strips CR/LF header injection', () => {
    const headers = resolveAddonRequestHeaders(defaultUa, { 'X-Custom': 'ok' }, '  MyAddon/1.0\r\nAuthorization: Bearer stolen ');
    expect(headers).toEqual({
      Accept: 'application/json',
      'X-Custom': 'ok',
      'User-Agent': 'MyAddon/1.0',
    });
  });

  it('falls back to default Griffin User-Agent when custom value is blank or pure CRLF', () => {
    expect(resolveAddonRequestHeaders(defaultUa, undefined, '   ')['User-Agent']).toBe(defaultUa);
    expect(resolveAddonRequestHeaders(defaultUa, undefined, '\r\nX-Bad: 1')['User-Agent']).toBe(defaultUa);
    expect(sanitizeUserAgent('\nEvil: true')).toBeUndefined();
  });
});
