/**
 * Griffin strict TrackMatcher vocabularies, detectors, and quality-comparison tiers
 * ported from Griffin-Desktop `TrackMatcher.kt` (`969924f3`).
 *
 * Kept under `app/src/griffin/` to isolate Griffin matching policy from upstream
 * `app/src/data/match/trackMatcher.ts` and minimize future merge conflicts.
 */

export type IdentityTier = 'WAIVED' | 'UNKNOWN' | 'EXTRA_ARTIST' | 'SHARED_CREDIT' | 'EXACT_CREDIT' | 'EXACT_ALL';

export const IDENTITY_TIER_RANK: Record<IdentityTier, number> = {
  WAIVED: 0,
  UNKNOWN: 1,
  EXTRA_ARTIST: 2,
  SHARED_CREDIT: 3,
  EXACT_CREDIT: 4,
  EXACT_ALL: 5,
};

export interface ScoredMatch<T> {
  candidate: T;
  score: number;
  identityTier: IdentityTier;
  albumEligible: boolean;
  closeDuration: boolean;
  metadataBonus: number;
}

/** Comparator sorting highest-confidence matches first (TrackMatcher.confidence). */
export function compareConfidence<T>(a: ScoredMatch<T>, b: ScoredMatch<T>): number {
  if (a.albumEligible !== b.albumEligible) return a.albumEligible ? -1 : 1;
  if (a.closeDuration !== b.closeDuration) return a.closeDuration ? -1 : 1;
  const tierDiff = IDENTITY_TIER_RANK[b.identityTier] - IDENTITY_TIER_RANK[a.identityTier];
  if (tierDiff !== 0) return tierDiff;
  return b.score - a.score;
}

export const EXTRA_UNREQUESTED_ARTIST = -15;
export const STRICT_CREDIT_OVERRIDE_SEC = 1;

/** Placeholders that must never trigger external/addon substitution. */
export const UNNAMED_ARTISTS = new Set(['', 'unknown', 'unknown artist', 'unknown artist(s)']);

/** Whether [artist] is empty or a generic placeholder. */
export function isUnnamed(artist: string | null | undefined): boolean {
  return UNNAMED_ARTISTS.has((artist ?? '').trim().toLowerCase());
}

/** Where YouTube Music prints a type label instead of an artist: "… — Música". */
export const YOUTUBE_TYPE_LABELS = new Set([
  'música',
  'musica',
  'vídeo',
  'video',
  'song',
  'album',
  'álbum',
  'artista',
  'artist',
]);

/** Bracketed channel labels that are not another name for the artist. */
export const ARTIST_NOISE_WORDS = new Set(['topic', 'vevo', 'official', 'audio', 'video', 'channel']);

/**
 * Portuguese featuring credit ("O Mundo É Mal (part. Clara Lima)", "part esp.").
 * Preserves English titles ("Part of Me") and numbered parts ("Part. 2", "Part II").
 */
export const PT_BR_FEATURING =
  /\bpart\.\s+(?!(?:\d|[ivx]+\b))[^)\]]*[)\]]?|\bpart\s+(?:esp\.?|especial)\b[^)\]]*[)\]]?/gi;

/** A bracketed guest credit, `(with X)` included, for counting credited artists. */
export const GUEST_ASIDE = /^(?:feat|ft|featuring|with)\b[\s\S]*$/i;

/** Extracts guest artist names from a title's feat./ft./featuring clause. */
export const FEATURED_NAMES = /\b(?:feat|ft|featuring)\b\.?\s*([^)\]]+)/gu;

/** Korean MR backing-track cues ("MR 반주", "MR 팩토리", "곡명 MR"). */
export const KOREAN_MR = /(?<![\p{L}\p{N}])mr\s*[가-힣]|[가-힣]\s+mr(?=\s*$)/u;

export const MARKER_TOKEN = /[\p{L}\p{N}]+/gu;

const DASH_PUNCT = /^\p{Pd}$/u;

// Ambiguous names (Kaito, Meiko, Takahashi, Sekai/星界, Chisa/知声, 可不) need an engine marker.
// Only "feat. Miku", "v flower" and "IA -ARIA" qualify as short forms.
export const VOICE_SYNTH_MARKERS = new RegExp(
  '(?<![\\p{L}\\p{N}])(?:vocaloid|synthv|synthesizer\\s*v|cevio|utau|neutrino|voiceroid|aisingers|' +
    'hatsune\\s*miku|(?:feat|ft|featuring)(?:\\.\\s*|\\s+)miku|kagamine\\s*(?:rin|len)|megurine\\s*luka|' +
    'kasane\\s*teto|kafu|gumi|megpoid|v\\s*flower|ia\\s*-\\s*aria|yuzuki\\s*yukari|zundamon|' +
    'adachi\\s*rei|otomachi\\s*una|kaai\\s*yuki)(?![\\p{L}\\p{N}])',
  'u',
);

export const CJK_VOICE_SYNTH =
  /ボカロ|ボーカロイド|보컬로이드|初音\s*ミク|하츠네\s*미쿠|鏡音\s*[リレ]ン|카가미네|巡音\s*ルカ|메구리네\s*루카|重音\s*テト|카사네\s*테토|카후|結月ゆかり|ずんだもん|足立レイ|音街ウナ|歌愛ユキ/u;

export const NON_ORIGINAL_ARTIST_PATTERNS =
  /(?<![\p{L}\p{N}])(?:karaoke|mr\s*(?:팩토리|공장|factory)|piano|music\s*box|ringtone|tribute|lo-?fi|cover|mobile\s*melody)(?![\p{L}\p{N}])|노래방|カラオケ|オルゴール|歌っちゃ王/gu;

/** Only these phrases carry a take across whitespace ("In St. Albans" is not "Inst."). */
export const COMPOUND_TAKES: Record<string, string> = {
  'music box': 'musicbox',
  'piano box': 'pianobox',
  'off vocal': 'offvocal',
  'minus one': 'minusone',
  'self cover': 'selfcover',
  '셀프 커버': '셀프커버',
  '8 bit': '8bit',
  'a cappella': 'acappella',
  'a capella': 'acapella',
  'lo fi': 'lofi',
  'mash up': 'mashup',
  'english ver': 'englishver',
  'eng ver': 'engver',
  'jp ver': 'jpver',
  'japanese ver': 'japanesever',
  'kr ver': 'krver',
  'korean ver': 'koreanver',
  'english version': 'englishversion',
  'eng version': 'engversion',
  'jp version': 'jpversion',
  'japanese version': 'japaneseversion',
  'kr version': 'krversion',
  'korean version': 'koreanversion',
};

export const GRIFFIN_VERSION_WORDS = new Set<string>([
  ...Object.values(COMPOUND_TAKES),
  '노래방', '가이드', 'ガイド無し', '오프보컬', 'orgel', '오르골', 'オルゴール',
  'piano', '피아노', 'ピアノ', 'guitar', '기타', 'ギター', 'violin', 'cello', 'chiptune',
  'tribute', 'ringtone', 'bgm', 'lullaby', '자장가', '우타이테', 'utaite', 'セルフカバー',
  'remix', 'remixes', 'rmx', 'refix', 'flip', 'bootleg', 'mashup', 'medley',
  'live', 'concert', 'unplugged', 'acoustic', 'instrumental', 'karaoke',
  'vocals', 'vocal', 'acapella', 'acappella', 'backing', 'stems', 'stem',
  'cover', 'demo', 'reprise', 'remake', 'rework', 'extended', 'edit',
  'version', 'mix', 'dub', 'vip', 'session', 'sessions',
  'sped', 'slowed', 'reverb', 'nightcore', 'lofi', 'orchestral', 'symphonic',
  'part', 'pt', 'chapter',
  'カバー', 'カラオケ', 'リミックス', 'ライブ', 'アコースティック',
  'インスト', 'バージョン', '歌ってみた', '踊ってみた', '弾いてみた',
  '翻唱', '现场', '混音',
  '커버', '라이브', '리믹스', '어쿠스틱',
  'inst', '인스트', '반주',
]);

export const VERSION_ALIASES: Record<string, string> = {
  '오프보컬': 'instrumental',
  offvocal: 'instrumental',
  minusone: 'instrumental',
  '노래방': 'karaoke',
  '가이드': 'karaoke',
  'ガイド無し': 'karaoke',
  'カラオケ': 'karaoke',
  orgel: 'musicbox',
  '오르골': 'musicbox',
  'オルゴール': 'musicbox',
  pianobox: 'piano',
  '피아노': 'piano',
  'ピアノ': 'piano',
  '기타': 'guitar',
  'ギター': 'guitar',
  '자장가': 'lullaby',
  '우타이테': 'cover',
  utaite: 'cover',
  '歌ってみた': 'cover',
  selfcover: 'cover',
  '셀프커버': 'cover',
  'セルフカバー': 'cover',
  engver: 'englishver',
  englishversion: 'englishver',
  engversion: 'englishver',
  jpver: 'japanesever',
  japaneseversion: 'japanesever',
  jpversion: 'japanesever',
  krver: 'koreanver',
  koreanversion: 'koreanver',
  krversion: 'koreanver',
  inst: 'instrumental',
  '인스트': 'instrumental',
  '반주': 'instrumental',
  'インスト': 'instrumental',
  '어쿠스틱': 'acoustic',
  'アコースティック': 'acoustic',
  '커버': 'cover',
  'カバー': 'cover',
  '翻唱': 'cover',
  '라이브': 'live',
  'ライブ': 'live',
  '现场': 'live',
  '리믹스': 'remix',
  'リミックス': 'remix',
  '混音': 'remix',
};

export const GRIFFIN_TRAILING_TAKES = new Set([
  '노래방', 'offvocal', '오프보컬', 'minusone', 'selfcover', '셀프커버', 'セルフカバー',
  'instrumental', 'karaoke', 'acapella', 'acappella', 'remix', 'rmx', 'nightcore',
  'inst', '인스트', '반주',
]);

export const REQUIRED_ALBUM_TAKES = new Set([
  'instrumental', 'karaoke', 'acapella', 'acappella', 'backing', 'stems', 'stem',
]);

export const GRIFFIN_NOVOCAL_TAKES = new Set([
  ...REQUIRED_ALBUM_TAKES,
  'musicbox', 'piano', 'guitar', 'violin', 'cello', '8bit', 'chiptune', 'tribute',
  'ringtone', 'bgm', 'lullaby', 'cover',
]);

/** A whole "(MR)" or "- MR" identifies a backing track. Mr. Hudson and Mr.Mr. do not. */
export function isMrTake(text: string): boolean {
  return text.trim() === 'mr' || KOREAN_MR.test(text);
}

/** Extracts normalized take markers from a normalized segment or title/album text. */
export function takeMarkers(text: string): Set<string> {
  const tokens = [...text.matchAll(MARKER_TOKEN)].map((m) => ({
    value: m[0],
    start: m.index ?? 0,
    end: (m.index ?? 0) + m[0].length,
  }));
  const marks = new Set<string>();
  if (isMrTake(text)) marks.add('instrumental');
  let i = 0;
  while (i < tokens.length) {
    const word = tokens[i++]!;
    const next = tokens[i];
    let compound: string | null = null;
    if (next) {
      const separator = text.slice(word.end, next.start);
      if (separator.length === 1 && DASH_PUNCT.test(separator)) {
        const joined = word.value + next.value;
        if (GRIFFIN_VERSION_WORDS.has(joined)) compound = joined;
      } else if (separator.trim() === '') {
        compound = COMPOUND_TAKES[`${word.value} ${next.value}`] ?? null;
      }
    }
    if (compound !== null) i++;
    const marker = compound ?? word.value;
    if (GRIFFIN_VERSION_WORDS.has(marker)) marks.add(VERSION_ALIASES[marker] ?? marker);
  }
  return marks;
}

/** "Vocals" and "Vo", which need their dot or colon to be the label: "Vocals Only" names nobody. */
const VOCAL_SPELLINGS = /(?<![\p{L}\p{N}])(?:vocals(?=\s*[.:]|\s+by(?![\p{L}\p{N}]))|vo(?=\s*[.:]))/gu;
/** What is printed ahead of a singer's name. */
const VOICE_LABEL = String.raw`(?<![\p{L}\p{N}])(?:vocal|보컬|ボーカル|cv|성우|声優)(?:[\s.:]+by)?(?![\p{L}\p{N}])`;
const VOICE_AFTER = new RegExp(`${VOICE_LABEL}(.*)`, 'gu');
/** The label printed again ahead of the next name: "Vo. 이스마엘 / Vo. 히스클리프". */
const VOICE_LABEL_AGAIN = new RegExp(String.raw`^[^\p{L}\p{N}]*${VOICE_LABEL}(?=.*[\p{L}\p{N}])`, 'u');
/** What is printed after it. */
const VOICE_BEFORE = /(.*?)(?<![\p{L}\p{N}])(?:ver|version|버전|バージョン)(?![\p{L}\p{N}])/gu;
const VOICE_SEPARATORS = /[,/·、×+]|\band\b/u;

/** The take words that can stand beside a singer's name without naming another take. */
const VOICE_WORDS = new Set(['vocal', 'version', 'バージョン']);

/** With the matcher's noise words, what stands where a singer's name would and is not one. */
const NOT_VOICES = new Set([
  ...VOICE_WORDS,
  'ver', '버전', 'only', 'cut', 'up', 'guide', 'main', 'lead', 'less', 'radio', 'stereo', 'mono',
  'studio', 'standard', 'mv', 'digital', 'cd', 'performance',
]);

/**
 * The singers or characters a normalized [segment], without its feat. credit, says a version is
 * by (`TrackMatcher.voicesIn`, Android `33ce31617`): "이스마엘" in "Vocal. 이스마엘" and "이스마엘 ver.".
 * None when it names another take ("Live ver.") or nobody ("Vocal", "Album Ver.").
 */
export function voicesIn(segment: string, wordsOf: (text: string) => string[], noise: ReadonlySet<string>): string[] {
  const text = segment.replace(VOCAL_SPELLINGS, 'vocal');
  if ([...takeMarkers(text)].some((mark) => !VOICE_WORDS.has(mark))) return [];
  const namesIn = (label: RegExp) =>
    [...text.matchAll(label)]
      .flatMap((m) => m[1]!.split(VOICE_SEPARATORS))
      .map((name) =>
        wordsOf(name.replace(VOICE_LABEL_AGAIN, ''))
          .filter((w) => !noise.has(w) && !NOT_VOICES.has(w) && !/^\p{Nd}+$/u.test(w))
          .join(' '),
      )
      .filter(Boolean);
  const after = namesIn(VOICE_AFTER);
  const before = namesIn(VOICE_BEFORE);
  // "ver." more than once is printed after each name: "이스마엘 Vocal ver. / 히스클리프 Vocal ver."
  const repeated = [...text.matchAll(VOICE_BEFORE)].length > 1;
  const [first, second] = repeated ? [before, after] : [after, before];
  return first.length ? first : second;
}

/**
 * Whether two songs, each as the singers of its title and of its album, are by the same ones. A name on
 * one side only is refused. A row naming nobody takes its single's name, and two plain titles must not
 * sit on singles named for different singers.
 */
export function sameVoices([asked, askedAlbum]: Set<string>[], [row, rowAlbum]: Set<string>[]): boolean {
  const same = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((v) => b.has(v));
  if (asked!.size) return same(asked!, row!.size ? row! : rowAlbum!);
  return !row!.size && (!askedAlbum!.size || !rowAlbum!.size || same(askedAlbum!, rowAlbum!));
}

export function hasVoiceSynth(
  normalizeFn: (text: string) => string,
  title: string,
  artist: string,
  album: string | null | undefined,
): boolean {
  for (const field of [title, artist, album]) {
    if (!field) continue;
    const text = normalizeFn(field);
    if (VOICE_SYNTH_MARKERS.test(text) || CJK_VOICE_SYNTH.test(text)) return true;
  }
  return false;
}

export function nonOriginalArtistMarkers(normalizeFn: (text: string) => string, artist: string): Set<string> {
  const text = normalizeFn(artist);
  return new Set([...text.matchAll(NON_ORIGINAL_ARTIST_PATTERNS)].map((m) => m[0]));
}

export function isAllLatinLetters(text: string): boolean {
  for (const ch of text) {
    if (/\p{L}/u.test(ch) && !/\p{Script=Latin}/u.test(ch)) return false;
  }
  return true;
}
