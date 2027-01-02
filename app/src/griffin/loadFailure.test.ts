// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLocale, setLocale } from '@/i18n';
import { loadFailureText } from './loadFailure';

const NO_CONNECTION = 'Couldn’t connect to the internet. Check your connection and play it again';
const before = getLocale();

describe('what is told of a song that failed to load', () => {
  beforeEach(() => {
    setLocale('en');
    vi.stubGlobal('navigator', { onLine: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setLocale(before);
  });

  // With a virtual adapter up, Windows says it is online with no internet behind it.
  it.each([
    'fetch failed',
    'net::ERR_INTERNET_DISCONNECTED',
    "Error invoking remote method 'bitchord-bridge:call': Error: net::ERR_NAME_NOT_RESOLVED",
    'net::ERR_NETWORK_CHANGED',
    'net::ERR_CONNECTION_REFUSED',
    'net::ERR_CONNECTION_TIMED_OUT',
    'net::ERR_ADDRESS_UNREACHABLE',
  ])('is a lost connection when the main process says %s', (message) => {
    expect(loadFailureText(new Error(message))).toBe(NO_CONNECTION);
    expect(loadFailureText(message)).toBe(NO_CONNECTION);
  });

  it.each(['LOGIN_REQUIRED', 'Sign in to confirm you’re not a bot', 'net::ERR_BLOCKED_BY_CLIENT', 'HTTP 403'])(
    'is the reason itself when online and it is another: %s',
    (message) => {
      expect(loadFailureText(new Error(message))).toBe(message);
    },
  );

  it('is YouTube’s own reason, whatever it reads like and offline too', () => {
    vi.stubGlobal('navigator', { onLine: false });
    const unplayable = Object.assign(new Error('fetch failed'), { name: 'UnplayableError' });
    expect(loadFailureText(unplayable)).toBe('fetch failed');
    expect(loadFailureText(new Error('LOGIN_REQUIRED'))).toBe(NO_CONNECTION);
  });

  it('is still told where there is no navigator to ask', () => {
    vi.stubGlobal('navigator', undefined);
    expect(loadFailureText(new Error('LOGIN_REQUIRED'))).toBe('LOGIN_REQUIRED');
  });
});
