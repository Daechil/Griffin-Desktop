import { useState } from 'react';
import { furiganaSegments } from '@/griffin/lyrics/furigana';
import { useT, type I18nKey } from '@/i18n';

// A made-up line, the phone app's sample: never a real song's words.
const LINE = '星空の下で歌おう';
const LINE_READ = '{星|ほし}{空|ぞら}の{下|した}で{歌|うた}おう';

const LAYERS = {
  original: 'guide.sample.original',
  translation: 'guide.sample.translation',
  reading: 'guide.sample.reading',
  furigana: 'guide.sample.furigana',
} as const satisfies Record<string, I18nKey>;
type Layer = keyof typeof LAYERS;

/** What each lyrics button does, tried on a line that needs no song and no network. */
export function LyricSample() {
  const t = useT();
  const [layer, setLayer] = useState<Layer>('translation');
  return (
    <figure className="mt-4 flex flex-col items-center gap-3 rounded-[14px] bg-quinary px-4 py-4 text-center">
      <div data-sample="" aria-live="polite" className="flex min-h-[76px] flex-col justify-center gap-1.5">
        <p lang="ja" className="type-title-1-emphasized">
          {layer === 'furigana'
            ? furiganaSegments(LINE_READ)!.map(({ base, ruby }, i) => (ruby ? <ruby key={i}>{base}<rt>{ruby}</rt></ruby> : base))
            : LINE}
        </p>
        {layer === 'translation' && <p className="type-body text-secondary">{t('guide.sample.translationLine')}</p>}
        {layer === 'reading' && <p className="type-body text-secondary">{t('guide.sample.readingLine')}</p>}
      </div>
      <div className="flex flex-wrap justify-center gap-1.5">
        {(Object.keys(LAYERS) as Layer[]).map((id) => (
          <button
            key={id}
            type="button"
            aria-pressed={layer === id}
            className={`rounded-pill px-3 py-1 type-callout-emphasized transition-colors ${
              layer === id ? 'bg-key-bg text-white' : 'bg-quaternary text-primary hover:bg-tertiary/30'
            }`}
            onClick={() => setLayer(id)}
          >
            {t(LAYERS[id])}
          </button>
        ))}
      </div>
      <figcaption className="type-footnote text-secondary">{t('guide.sample.hint')}</figcaption>
    </figure>
  );
}
