import type { ReactNode } from 'react';
import { EmptyState, stateStyles } from '@/components/music/States';
import { useYtAuth } from '@/extension/useYtAuth';
import { useT } from '@/i18n';
import { AccountButton } from '@/shell/AccountButton';

/**
 * A feed page (Home, New) with no shelves to show, so the body is never blank:
 * signed out it offers the sign-in, otherwise a retry. [skeleton] stands in
 * while the answer isn't final yet (a fetch in flight, or auth still unread).
 */
export function EmptyFeed({
  pending,
  skeleton,
  onRetry,
  failed = false,
}: {
  pending: boolean;
  skeleton: ReactNode;
  onRetry: () => void;
  failed?: boolean;
}) {
  const t = useT();
  const status = useYtAuth();
  if (pending) return skeleton;
  if (!failed) {
    if (status.state === 'checking') return skeleton;
    if (status.state === 'ready' && !status.unreadable && !status.auth.signedIn) {
      return (
        <EmptyState title={t('states.emptyFeedSignInTitle')} detail={t('states.emptyFeedSignInDetail')}>
          <div className="mt-3 flex w-full justify-center">
            <AccountButton />
          </div>
        </EmptyState>
      );
    }
  }
  return (
    <EmptyState title={t('states.emptyFeedTitle')} detail={t('states.emptyFeedDetail')}>
      <button className={stateStyles.button} onClick={onRetry}>
        {t('common.retry')}
      </button>
    </EmptyState>
  );
}
