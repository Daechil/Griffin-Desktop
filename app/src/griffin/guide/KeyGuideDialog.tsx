import { ExternalLink } from 'lucide-react';
import type { AiProviderId } from '@bitchord/shared/griffin/aiKey';
import { DialogButton } from '@/components/Dialog';
import { useT, type I18nKey } from '@/i18n';
import { GuideWindow } from './GuideWindow';
import { ISSUER_URLS, openHttps } from './issuers';

interface KeyGuide {
  title: I18nKey;
  steps: { name: I18nKey; detail: I18nKey; link?: { label: I18nKey; url: string } }[];
  notes: I18nKey[];
  questions: [I18nKey, I18nKey][];
}

const GUIDES: Record<AiProviderId, KeyGuide> = {
  gemini: {
    title: 'keyGuide.geminiTitle',
    steps: [
      { name: 'keyGuide.gemini1', detail: 'keyGuide.gemini1Detail', link: { label: 'keyGuide.openStudio', url: ISSUER_URLS.gemini } },
      { name: 'keyGuide.gemini2', detail: 'keyGuide.gemini2Detail' },
      { name: 'keyGuide.gemini3', detail: 'keyGuide.gemini3Detail' },
    ],
    notes: ['keyGuide.geminiNote1', 'keyGuide.geminiNote2', 'keyGuide.geminiNote3'],
    questions: [
      ['keyGuide.geminiQ1', 'keyGuide.geminiA1'],
      ['keyGuide.geminiQ2', 'keyGuide.geminiA2'],
    ],
  },
  claude: {
    title: 'keyGuide.claudeTitle',
    steps: [
      { name: 'keyGuide.claude1', detail: 'keyGuide.claude1Detail' },
      { name: 'keyGuide.claude2', detail: 'keyGuide.claude2Detail', link: { label: 'keyGuide.openBilling', url: ISSUER_URLS.claudeBilling } },
      { name: 'keyGuide.claude3', detail: 'keyGuide.claude3Detail', link: { label: 'keyGuide.openKeys', url: ISSUER_URLS.claudeKeys } },
      { name: 'keyGuide.claude4', detail: 'keyGuide.claude4Detail' },
      { name: 'keyGuide.claude5', detail: 'keyGuide.claude5Detail' },
    ],
    notes: ['keyGuide.claudeNote1', 'keyGuide.claudeNote2', 'keyGuide.claudeNote3'],
    questions: [
      ['keyGuide.claudeQ1', 'keyGuide.claudeA1'],
      ['keyGuide.claudeQ2', 'keyGuide.claudeA2'],
    ],
  },
};

const heading = 'mt-5 mb-1.5 type-subhead-emphasized text-secondary';

/** How to get [provider]'s key, step by step: the same window from the guide, the settings and the help page. */
export function KeyGuideDialog({ provider, onClose }: { provider: AiProviderId; onClose: () => void }) {
  const t = useT();
  const guide = GUIDES[provider];
  return (
    <GuideWindow
      data-key-guide={provider}
      title={t(guide.title)}
      onClose={onClose}
      head={<h2 className="type-title-2-emphasized">{t(guide.title)}</h2>}
      foot={
        <DialogButton tone="primary" autoFocus onClick={onClose}>
          {t('common.close')}
        </DialogButton>
      }
    >
      <ol className="flex flex-col gap-3">
        {guide.steps.map((step, i) => (
          <li key={step.name} className="flex gap-3">
            <span aria-hidden="true" className="grid size-6 flex-none place-items-center rounded-full bg-key-bg type-callout-emphasized text-white">
              {i + 1}
            </span>
            <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
              <span className="type-body-emphasized">{t(step.name)}</span>
              <span className="type-callout text-secondary">{t(step.detail)}</span>
              {step.link && (
                <DialogButton className="mt-1 inline-flex items-center gap-1.5" onClick={() => openHttps(step.link!.url)}>
                  {t(step.link.label)}
                  <ExternalLink size={14} aria-hidden="true" />
                </DialogButton>
              )}
            </div>
          </li>
        ))}
      </ol>
      <h3 className={heading}>{t('keyGuide.notes')}</h3>
      <ul className="flex list-disc flex-col gap-1 ps-5 type-callout text-secondary">
        {guide.notes.map((note) => (
          <li key={note}>{t(note)}</li>
        ))}
      </ul>
      <h3 className={heading}>{t('keyGuide.questions')}</h3>
      <dl className="flex flex-col gap-2 type-callout">
        {guide.questions.map(([question, answer]) => (
          <div key={question}>
            <dt className="type-callout-emphasized">{t(question)}</dt>
            <dd className="m-0 text-secondary">{t(answer)}</dd>
          </div>
        ))}
      </dl>
    </GuideWindow>
  );
}
