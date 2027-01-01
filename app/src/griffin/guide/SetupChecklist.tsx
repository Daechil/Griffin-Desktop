import { Check, Circle } from 'lucide-react';
import { useEffect } from 'react';
import { useYtAuth } from '@/extension/useYtAuth';
import { useSpotifySignedIn } from '@/extension/useSpotifyAuth';
import { ensureLosslessLoaded, useGriffinLossless } from '@/griffin/lossless/losslessStore';
import { useGriffinTranslationSettings } from '@/griffin/lyrics/translationSettings';
import { useT, type I18nKey } from '@/i18n';
import { useLyricsSettings } from '@/lyrics/settings';
import { refreshAiKeys, useAiKeys } from './aiKeys';

/** Settings › Appearance with the lyrics and AI window open. */
export const AI_SETTINGS_PATH = '/settings/appearance?lyrics=ai';

interface Check {
  id: 'youtube' | 'syllables' | 'ai' | 'lossless' | 'spotify';
  label: I18nKey;
  done: boolean;
  to: string;
}

function useSetupChecks(): Check[] {
  const youtube = useYtAuth();
  const spotify = useSpotifySignedIn();
  const syllables = useLyricsSettings((s) => s.preferSyllables);
  const aiOn = useGriffinTranslationSettings((s) => s.claudeEnabled);
  const provider = useGriffinTranslationSettings((s) => s.aiProvider);
  const aiKey = useAiKeys((s) => s[provider]);
  const sources = useGriffinLossless((s) => s.snapshot?.providers);
  useEffect(() => {
    void refreshAiKeys();
    void ensureLosslessLoaded();
  }, []);
  return [
    { id: 'youtube', label: 'guide.check.youtube', done: youtube.state === 'ready' && youtube.auth.signedIn, to: '/settings/account' },
    { id: 'syllables', label: 'guide.check.syllables', done: syllables, to: '/settings/appearance' },
    { id: 'ai', label: 'guide.check.ai', done: aiOn && aiKey, to: AI_SETTINGS_PATH },
    { id: 'lossless', label: 'guide.check.lossless', done: Object.values(sources ?? {}).some((s) => s.enabled), to: '/settings/addons' },
    { id: 'spotify', label: 'guide.check.spotify', done: spotify, to: '/spotify' },
  ];
}

/** What is on and what is left, each with a way to its setting. */
export function SetupChecklist({ onGo }: { onGo: (to: string) => void }) {
  const t = useT();
  return (
    <ul className="overflow-hidden rounded-[14px] bg-quinary ring-1 ring-white/10">
      {useSetupChecks().map(({ id, label, done, to }) => (
        <li key={id} data-check={id} data-done={done} className="flex items-center gap-3 px-4 py-2 [&+&]:border-t-[0.5px] [&+&]:border-t-divider">
          {done ? (
            <Check size={18} className="flex-none text-green" aria-label={t('guide.check.done')} />
          ) : (
            <Circle size={18} className="flex-none text-tertiary" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1 type-body">{t(label)}</span>
          <button
            type="button"
            className="flex-none rounded-pill bg-quaternary px-3 py-1 type-callout-emphasized hover:bg-tertiary/30"
            aria-label={`${t(label)}: ${t(done ? 'guide.check.open' : 'guide.check.setUp')}`}
            onClick={() => onGo(to)}
          >
            {t(done ? 'guide.check.open' : 'guide.check.setUp')}
          </button>
        </li>
      ))}
    </ul>
  );
}
