import { Fragment } from 'react';
import { useT, type I18nKey } from '@/i18n';

/** The player's keys (shell/useKeyboardShortcuts.ts). Each entry is one way to do it; keys within are pressed together or are a pair. */
export const SHORTCUTS: { label: I18nKey; ways: string[][] }[] = [
  { label: 'guide.keys.play', ways: [['Space']] },
  { label: 'guide.keys.fullScreen', ways: [['F']] },
  { label: 'guide.keys.lyrics', ways: [['L']] },
  { label: 'guide.keys.mute', ways: [['M']] },
  { label: 'guide.keys.volume', ways: [['↑', '↓']] },
  { label: 'guide.keys.skip', ways: [['Ctrl', '→', '←']] },
  { label: 'guide.keys.search', ways: [['/'], ['Ctrl', 'F']] },
  { label: 'guide.keys.close', ways: [['Esc']] },
];

const key = 'inline-grid min-w-6 place-items-center rounded-[6px] bg-quaternary px-1.5 py-0.5 font-sans type-callout-emphasized';

export function ShortcutTable() {
  const t = useT();
  return (
    <dl className="grid grid-cols-2 gap-x-5 gap-y-2 max-sm:grid-cols-1">
      {SHORTCUTS.map(({ label, ways }) => (
        <div key={label} data-shortcut="" className="flex items-center justify-between gap-3">
          <dt className="min-w-0 type-callout text-secondary">{t(label)}</dt>
          <dd className="m-0 flex flex-none items-center gap-1">
            {ways.map((keys, i) => (
              <Fragment key={keys.join()}>
                {i > 0 && <span className="type-footnote text-tertiary">{t('guide.keys.or')}</span>}
                {keys.map((name) => (
                  <kbd key={name} className={key}>
                    {name}
                  </kbd>
                ))}
              </Fragment>
            ))}
          </dd>
        </div>
      ))}
    </dl>
  );
}
