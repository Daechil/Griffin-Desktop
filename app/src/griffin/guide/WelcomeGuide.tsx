import { Check, Headphones, Languages, Library, Users, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { DialogButton } from '@/components/Dialog';
import { useSpotifySignedIn } from '@/extension/useSpotifyAuth';
import { useYtAuth } from '@/extension/useYtAuth';
import { useT, type I18nKey } from '@/i18n';
import { AccountButton } from '@/shell/AccountButton';
import { toast } from '@/state/toast';
import { AiChooser } from './AiChooser';
import { refreshAiKeys, useAiKeys } from './aiKeys';
import { GUIDE_PAGE_COUNT, useGuide } from './guideStore';
import { GuideWindow, headButton } from './GuideWindow';
import { LyricSample } from './LyricSample';
import { SetupChecklist } from './SetupChecklist';
import { ShortcutTable } from './Shortcuts';

interface GuidePage {
  id: 'welcome' | 'lyrics' | 'ai' | 'sound' | 'music' | 'together' | 'keys' | 'ready';
  /** Where "Take me there" goes. */
  to?: string;
  lines: I18nKey[];
}

export const GUIDE_PAGES: GuidePage[] = [
  { id: 'welcome', lines: ['guide.welcome.body1', 'guide.welcome.body2'] },
  { id: 'lyrics', lines: ['guide.lyrics.body1', 'guide.lyrics.body2', 'guide.lyrics.body3'] },
  { id: 'ai', lines: ['guide.ai.body1', 'guide.ai.body2'] },
  { id: 'sound', to: '/settings/addons', lines: ['guide.sound.body1', 'guide.sound.body2', 'guide.sound.body3'] },
  { id: 'music', to: '/spotify', lines: ['guide.music.body1', 'guide.music.body2', 'guide.music.body3'] },
  { id: 'together', to: '/settings/listen-together', lines: ['guide.together.body1', 'guide.together.body2', 'guide.together.body3'] },
  { id: 'keys', to: '/settings/desktop', lines: ['guide.keys.body1', 'guide.keys.body2', 'guide.keys.body3'] },
  { id: 'ready', lines: ['guide.ready.body1', 'guide.ready.body2', 'guide.ready.body3'] },
];

/** The eight pages a new listener sees once. [onGo] leaves for another page; the guide waits where it was. */
export function WelcomeGuide({ onGo }: { onGo: (to: string) => void }) {
  const t = useT();
  const index = useGuide((s) => s.page);
  const aiAsked = useGuide((s) => s.aiAsked);
  const { next, back, finish, askedAboutAi } = useGuide.getState();
  const hasKey = useAiKeys((s) => s.claude || s.gemini);
  const [asking, setAsking] = useState(false);
  const main = useRef<HTMLButtonElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const page = GUIDE_PAGES[index]!;
  const last = index === GUIDE_PAGE_COUNT - 1;

  useEffect(() => void refreshAiKeys(), []);
  // A new page starts at its top, with Enter ready to go on.
  useEffect(() => {
    main.current?.focus({ preventScroll: true });
    top.current?.scrollIntoView?.({ block: 'end' });
  }, [index]);

  const skip = () => {
    finish(hasKey);
    if (!last) toast(t('guide.skipped'));
  };
  const forward = () => {
    if (last) return finish(hasKey);
    if (page.id === 'ai' && !hasKey && !aiAsked) {
      askedAboutAi();
      return setAsking(true);
    }
    next();
  };

  return (
    <>
      <GuideWindow
        data-guide={page.id}
        title={t('guide.title')}
        closeOnScrim={false}
        steady
        onClose={skip}
        head={
          <>
            <span className="flex flex-1 justify-start">
              {index > 0 && (
                <button type="button" className={headButton} onClick={back}>
                  {t('guide.back')}
                </button>
              )}
            </span>
            <span aria-hidden="true" className="type-callout-emphasized">
              {t('guide.title')}
            </span>
            <span className="flex flex-1 justify-end">
              {!last && (
                <button type="button" className={headButton} onClick={skip}>
                  {t('guide.skip')}
                </button>
              )}
            </span>
          </>
        }
        foot={
          <>
            <span className="flex flex-1 items-center gap-2.5">
              <span aria-hidden="true" className="flex gap-1.5">
                {GUIDE_PAGES.map(({ id }, i) => (
                  <span key={id} className={`size-1.5 rounded-full ${i === index ? 'bg-key' : 'bg-quaternary'}`} />
                ))}
              </span>
              <span className="type-footnote text-secondary">{t('guide.progress', { page: index + 1, total: GUIDE_PAGE_COUNT })}</span>
            </span>
            {page.to && <DialogButton onClick={() => onGo(page.to!)}>{t('guide.goThere')}</DialogButton>}
            {page.id === 'ai' && !hasKey && <DialogButton onClick={forward}>{t('guide.ai.later')}</DialogButton>}
            <DialogButton ref={main} tone="primary" onClick={forward}>
              {t(last ? 'guide.start' : 'guide.next')}
            </DialogButton>
          </>
        }
      >
        <div ref={top} />
        <div aria-live="polite">
          <h2 className="type-title-1-emphasized">{t(`guide.${page.id}.title`)}</h2>
          <ul className="mt-3 flex flex-col gap-1.5 type-body text-secondary">
            {page.lines.map((line) => (
              <li key={line}>{t(line)}</li>
            ))}
          </ul>
        </div>
        <PageExtra id={page.id} onGo={onGo} />
      </GuideWindow>
      {asking && (
        <ConfirmDialog
          title={t('guide.ai.askTitle')}
          confirmLabel={t('guide.ai.askConfirm')}
          cancelLabel={t('guide.ai.askChoose')}
          onCancel={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            next();
          }}
        >
          <p>{t('guide.ai.askBody1')}</p>
          <p>{t('guide.ai.askBody2')}</p>
        </ConfirmDialog>
      )}
    </>
  );
}

function PageExtra({ id, onGo }: { id: GuidePage['id']; onGo: (to: string) => void }) {
  const t = useT();
  switch (id) {
    case 'welcome':
      return <Welcome />;
    case 'lyrics':
      return <LyricSample />;
    case 'ai':
      return (
        <>
          <h3 className="mt-5 mb-2 type-subhead-emphasized text-secondary">{t('guide.ai.choose')}</h3>
          <AiChooser />
        </>
      );
    case 'sound':
      return (
        <Facts
          rows={[
            ['Lossless', t('guide.sound.lossless')],
            ['Hi-Res Lossless', t('guide.sound.hiRes')],
          ]}
        />
      );
    case 'music':
      return <Accounts />;
    case 'together':
      return <NeedsSignIn />;
    case 'keys':
      return (
        <div className="mt-4 rounded-[14px] bg-quinary px-4 py-3">
          <ShortcutTable />
        </div>
      );
    case 'ready':
      return (
        <>
          <h3 className="mt-5 mb-2 type-subhead-emphasized text-secondary">{t('guide.check.title')}</h3>
          <SetupChecklist onGo={onGo} />
        </>
      );
  }
}

const HIGHLIGHTS: [LucideIcon, I18nKey][] = [
  [Languages, 'guide.welcome.lyrics'],
  [Headphones, 'guide.welcome.sound'],
  [Library, 'guide.welcome.music'],
  [Users, 'guide.welcome.together'],
];

function useYouTubeSignedIn(): boolean {
  const status = useYtAuth();
  return status.state === 'ready' && status.auth.signedIn;
}

function Welcome() {
  const t = useT();
  const signedIn = useYouTubeSignedIn();
  return (
    <>
      <ul className="mt-5 grid grid-cols-2 gap-2.5">
        {HIGHLIGHTS.map(([Icon, label]) => (
          <li key={label} className="flex items-center gap-3 rounded-[14px] bg-quinary px-4 py-3.5 type-body-emphasized">
            <Icon size={20} className="flex-none text-key" aria-hidden="true" />
            {t(label)}
          </li>
        ))}
      </ul>
      <div className="mt-5 flex justify-center">
        {signedIn ? (
          <p role="status" className="flex items-center gap-1.5 type-body">
            <Check size={16} className="text-green" aria-hidden="true" />
            {t('guide.welcome.signedIn')}
          </p>
        ) : (
          <div className="w-[min(280px,100%)]">
            <AccountButton />
          </div>
        )}
      </div>
    </>
  );
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="mt-4 rounded-[14px] bg-quinary px-4 py-1.5">
      {rows.map(([name, value]) => (
        <div key={name} className="flex items-center justify-between gap-4 py-1.5 type-body">
          <dt>{name}</dt>
          <dd className="m-0 text-secondary">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Accounts() {
  const t = useT();
  const youtube = useYouTubeSignedIn();
  const spotify = useSpotifySignedIn();
  return (
    <Facts
      rows={[
        ['YouTube Music', t(youtube ? 'guide.music.signedIn' : 'guide.music.signedOut')],
        ['Spotify', t(spotify ? 'guide.music.connected' : 'guide.music.notConnected')],
      ]}
    />
  );
}

function NeedsSignIn() {
  const t = useT();
  return useYouTubeSignedIn() ? null : <p className="mt-4 type-callout text-secondary">{t('guide.together.signIn')}</p>;
}
