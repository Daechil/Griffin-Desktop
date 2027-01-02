import { t } from '@/i18n';

/** How a browser says that a request never got an answer, also where the resolver has made text of it. */
const NO_ANSWER = /failed to fetch|networkerror when attempting|network request failed/i;

/** What the listener is told when a song fails to load: YouTube's own reason as it is, a lost connection in their language. */
export function loadFailureText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && error.name === 'UnplayableError') return message;
  return NO_ANSWER.test(message) || navigator.onLine === false ? t('player.loadNoConnection') : message;
}
