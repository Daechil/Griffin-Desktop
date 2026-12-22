import type { ReactNode } from 'react';
import { PrefetchLink } from '@/components/PrefetchLink';
// GRIFFIN: i18n
import { useT } from '@/i18n';

/** A page-sized message, centred: also the Spotify page's sign-in invitation. */
export const stateStyles = {
  state: 'mx-auto my-20 flex max-w-[420px] flex-col items-center gap-2 px-(--body-gutter) text-center',
  title: 'type-title-2-emphasized',
  detail: 'type-body-tall text-secondary',
  button: 'mt-3 inline-flex h-8 items-center rounded-pill bg-key-bg px-4 type-body-emphasized text-white',
};

/** In place of a YouTube page when the extension isn't installed (prompt §1): an invitation, not an error. */
export function NeedsExtension({ what = 'YouTube Music' }: { what?: string }) {
  const t = useT();
  return (
    <div className={stateStyles.state}>
      <p className={stateStyles.title}>{t('states.needsExtensionTitle', { what })}</p>
      <p className={stateStyles.detail}>{t('states.needsExtensionDetail')}</p>
      <PrefetchLink to="/extension" className={stateStyles.button}>
        {t('banner.getExtension')}
      </PrefetchLink>
    </div>
  );
}

// GRIFFIN: detect raw youtubei.js / InnerTube schema & parser exceptions so users never see internal English errors.
const INNERTUBE_PARSER_ERROR_RE =
  /expected node of any type|type mismatch|got itemsection|musiccarouselshelf|musictastebuildershelf|parsingerror|innertubeerror/i;

export function isInnertubeParserError(error: unknown): boolean {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? '');
  return INNERTUBE_PARSER_ERROR_RE.test(raw);
}

export function LoadError({
  error,
  detail,
  onRetry,
}: {
  error: unknown;
  detail?: string;
  onRetry: () => void;
}) {
  const t = useT();
  // GRIFFIN: prefer caller-provided localized detail or wrapped parser-error copy over raw internal exceptions.
  const message =
    detail ??
    (isInnertubeParserError(error)
      ? t('states.parserLoadError')
      : error instanceof Error
        ? error.message
        : String(error));
  return (
    <div className={stateStyles.state}>
      <p className={stateStyles.title}>{t('states.loadErrorTitle')}</p>
      <p className={stateStyles.detail}>{message}</p>
      <button className={stateStyles.button} onClick={onRetry}>
        {t('common.retry')}
      </button>
    </div>
  );
}

// GRIFFIN: optional children for an action under the message (sign-in, retry).
export function EmptyState({ title, detail, children }: { title: string; detail?: string; children?: ReactNode }) {
  return (
    <div className={stateStyles.state}>
      <p className={stateStyles.title}>{title}</p>
      {detail && <p className={stateStyles.detail}>{detail}</p>}
      {children}
    </div>
  );
}

/** A later page of a long list failed: what's loaded stays, with a way to try again. */
export function LoadMoreError({ onRetry }: { onRetry: () => void }) {
  const t = useT();
  return (
    <div className="flex items-center justify-center gap-2.5 px-(--body-gutter) pt-6 pb-10 type-callout text-secondary">
      <span>{t('states.loadMoreError')}</span>
      <button className="type-callout-emphasized text-key" onClick={onRetry}>
        {t('common.retry')}
      </button>
    </div>
  );
}
