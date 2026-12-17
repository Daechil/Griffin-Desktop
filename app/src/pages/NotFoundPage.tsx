import { PageHeader } from '@/components/PageHeader';
import { PrefetchLink } from '@/components/PrefetchLink';
// GRIFFIN: i18n
import { useT } from '@/i18n';

export default function NotFoundPage() {
  const t = useT();
  return (
    <>
      <PageHeader title={t('page.notFoundTitle')} />
      <p className="mx-(--body-gutter) my-2 type-title-3 text-secondary">
        {t('page.notFoundBody')}{' '}
        <PrefetchLink to="/home" className="text-key hover:underline">
          {t('page.goHome')}
        </PrefetchLink>
      </p>
    </>
  );
}
