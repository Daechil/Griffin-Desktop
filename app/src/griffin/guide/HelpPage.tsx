import { ChevronDown, ChevronRight, ExternalLink, type LucideIcon } from 'lucide-react';
import { GraduationCap, Headphones, Keyboard, Languages, Library, Lightbulb, ListChecks, Sparkles, Users } from 'lucide-react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';
import { PageHeader } from '@/components/PageHeader';
import { useT, type I18nKey } from '@/i18n';
import { settingsUi } from '@/pages/settingsStyles';
import { toast } from '@/state/toast';
import { useGuide } from './guideStore';
import { openHttps } from './issuers';
import { AI_SETTINGS_PATH, SetupChecklist } from './SetupChecklist';
import { ShortcutTable } from './Shortcuts';
import { showTipsAgain } from './tips';

interface Topic {
  id: 'lyrics' | 'ai' | 'sound' | 'music' | 'together' | 'keys';
  Icon: LucideIcon;
  to: string;
  lines: I18nKey[];
}

const TOPICS: Topic[] = [
  {
    id: 'lyrics',
    Icon: Languages,
    to: '/settings/appearance',
    lines: ['help.lyrics.1', 'help.lyrics.2', 'help.lyrics.3', 'help.lyrics.4'],
  },
  { id: 'ai', Icon: Sparkles, to: AI_SETTINGS_PATH, lines: ['help.ai.1', 'help.ai.2', 'help.ai.3'] },
  { id: 'sound', Icon: Headphones, to: '/settings/addons', lines: ['help.sound.1', 'help.sound.2', 'help.sound.3', 'help.sound.4'] },
  { id: 'music', Icon: Library, to: '/spotify', lines: ['help.music.1', 'help.music.2', 'help.music.3'] },
  { id: 'together', Icon: Users, to: '/settings/listen-together', lines: ['help.together.1', 'help.together.2', 'help.together.3'] },
  { id: 'keys', Icon: Keyboard, to: '/settings/desktop', lines: ['help.keys.1', 'help.keys.2'] },
];

const rowClass = `${settingsUi.integration} ${settingsUi.linkRow}`;
const summaryClass = `${rowClass} list-none [&::-webkit-details-marker]:hidden`;
const actionClass = 'rounded-pill bg-quaternary px-3.5 py-1.5 type-callout-emphasized text-primary hover:bg-tertiary/30';

/** Settings › Help & tips: the guide and the tips again, what is set up, and a card per subject. */
export default function HelpPage() {
  const t = useT();
  const navigate = useNavigate();
  const replay = useGuide((s) => s.replay);
  return (
    <div className={settingsUi.centered}>
      <PageHeader title={t('help.title')} back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <ActionRow Icon={GraduationCap} label={t('help.guideAgain')} onClick={replay} />
          <ActionRow
            Icon={Lightbulb}
            label={t('help.tipsAgain')}
            onClick={() => {
              void showTipsAgain();
              toast(t('help.tipsAgainDone'));
            }}
          />
          <Fold Icon={ListChecks} label={t('guide.check.title')}>
            <SetupChecklist onGo={(to) => navigate(to)} />
          </Fold>
        </section>

        <h2 className={settingsUi.sectionHeader}>{t('help.topics')}</h2>
        <section className={settingsUi.group}>
          {TOPICS.map(({ id, Icon, to, lines }) => (
            <Fold key={id} topic={id} Icon={Icon} label={t(`help.${id}.title`)}>
              {id === 'keys' && (
                <div className="mb-3">
                  <ShortcutTable />
                </div>
              )}
              <ul className="flex list-disc flex-col gap-1 ps-5 type-body text-secondary">
                {lines.map((line) => (
                  <li key={line}>{t(line)}</li>
                ))}
              </ul>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" className={actionClass} onClick={() => navigate(to)}>
                  {t('guide.goThere')}
                </button>
                {id === 'ai' && (
                  <>
                    <KeyGuideButton provider="gemini" />
                    <KeyGuideButton provider="claude" />
                  </>
                )}
              </div>
            </Fold>
          ))}
        </section>

        <section className={`${settingsUi.group} mt-4`}>
          <ActionRow Icon={Sparkles} label={t('help.whatsNew')} external onClick={() => openHttps(GRIFFIN_BRAND.githubReleasesUrl)} />
        </section>
      </div>
    </div>
  );
}

function KeyGuideButton({ provider }: { provider: 'gemini' | 'claude' }) {
  const t = useT();
  const openKeyGuide = useGuide((s) => s.openKeyGuide);
  return (
    <button type="button" className={actionClass} onClick={() => openKeyGuide(provider)}>
      {t(provider === 'gemini' ? 'help.geminiKey' : 'help.claudeKey')}
    </button>
  );
}

function ActionRow({ Icon, label, external = false, onClick }: { Icon: LucideIcon; label: string; external?: boolean; onClick: () => void }) {
  return (
    <button type="button" className={rowClass} onClick={onClick}>
      <Icon size={20} aria-hidden="true" />
      <span className={settingsUi.integrationName}>{label}</span>
      <span className={settingsUi.value}>{external ? <ExternalLink size={15} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}</span>
    </button>
  );
}

/** A row that unfolds in place. */
function Fold({ Icon, label, topic, children }: { Icon: LucideIcon; label: string; topic?: string; children: ReactNode }) {
  return (
    <details data-topic={topic} className="group/fold">
      <summary className={summaryClass}>
        <Icon size={20} aria-hidden="true" />
        <span className={settingsUi.integrationName}>{label}</span>
        <span className={settingsUi.value}>
          <ChevronDown size={16} aria-hidden="true" className="transition-transform group-open/fold:rotate-180" />
        </span>
      </summary>
      <div className="px-4 pt-1 pb-4">{children}</div>
    </details>
  );
}
