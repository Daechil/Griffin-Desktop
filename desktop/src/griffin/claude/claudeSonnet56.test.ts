import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CACHE_VERSION, ClaudeLyricsCache, sha256Hex, translationCacheKey } from './claudeCache';
import { ClaudeDiagnosticsLog } from './claudeDiagnostics';
import {
  ALLOWED_CLAUDE_MODELS,
  ClaudeProxy,
  isAllowedClaudeModel,
  isModelGoneResponse,
  validateActiveConfig,
  validateBackgroundRequest,
  validateExplainSongRequest,
  validateFuriganaRequest,
  validateNativeNameRequest,
  validateReadingRequest,
  validateTranslateRequest,
  type FetchLike,
} from './claudeProxy';
import { ClaudeKeyStore, type SafeStorageLike } from './claudeStore';
import { CLAUDE_HAIKU, CLAUDE_SONNET, CLAUDE_SONNET_LEGACY, ClaudeUsageTracker } from './claudeUsage';

const memoryCrypto: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(`ENC:${s}`, 'utf8'),
  decryptString: (b) => b.toString('utf8').replace(/^ENC:/, ''),
};

function makeClaudeResponse(
  text: string,
  opts: {
    status?: number;
    stopReason?: string;
    stopCategory?: unknown;
    inputTokens?: number;
    outputTokens?: number;
    cacheRead?: number;
    cacheWrite?: number;
  } = {},
): Response {
  const payload: Record<string, unknown> = {
    stop_reason: opts.stopReason ?? 'end_turn',
    content: [{ type: 'text', text }],
    usage: {
      input_tokens: opts.inputTokens ?? 100,
      output_tokens: opts.outputTokens ?? 50,
      ...(opts.cacheRead ? { cache_read_input_tokens: opts.cacheRead } : {}),
      ...(opts.cacheWrite ? { cache_creation_input_tokens: opts.cacheWrite } : {}),
    },
  };
  if (opts.stopCategory !== undefined) {
    payload.stop_details = { category: opts.stopCategory };
  }
  return new Response(JSON.stringify(payload), { status: opts.status ?? 200 });
}

function assertNoForbiddenSchemaKeywords(node: unknown): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) assertNoForbiddenSchemaKeywords(item);
    return;
  }
  const obj = node as Record<string, unknown>;
  expect(obj).not.toHaveProperty('nullable');
  for (const val of Object.values(obj)) assertNoForbiddenSchemaKeywords(val);
}

function assertValidClaude56Body(body: Record<string, unknown>, expectedEffort: string): void {
  expect(body).not.toHaveProperty('thinking');
  expect(body).not.toHaveProperty('tool_choice');
  expect(body).not.toHaveProperty('temperature');
  expect(body).not.toHaveProperty('top_p');
  expect(body).not.toHaveProperty('top_k');

  const messages = body.messages as Array<{ role: string }>;
  expect(Array.isArray(messages)).toBe(true);
  expect(messages.every((m) => m.role !== 'assistant')).toBe(true);

  const outputConfig = body.output_config as { effort?: string; format?: { schema?: unknown } };
  expect(outputConfig.effort).toBe(expectedEffort);
  assertNoForbiddenSchemaKeywords(outputConfig.format?.schema);
}

describe('Claude Sonnet 5.6 migration & compatibility', () => {
  const dirs: string[] = [];

  function setup(fetchImpl: FetchLike) {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-sonnet56-'));
    dirs.push(dir);
    const store = new ClaudeKeyStore({ filePath: join(dir, 'keys.json'), crypto: memoryCrypto });
    store.setApiKey(['sk', 'ant', 'test', 'sonnet56-key-123456'].join('-'));
    const usage = new ClaudeUsageTracker({ filePath: join(dir, 'usage.json'), monthProvider: () => '2026-12' });
    const diagnostics = new ClaudeDiagnosticsLog(join(dir, 'diag.json'));
    const cache = new ClaudeLyricsCache(join(dir, 'cache'));
    const proxy = new ClaudeProxy({
      store,
      usage,
      diagnostics,
      cache,
      fetchImpl,
      initialEnabled: true,
    });
    return { dir, store, usage, diagnostics, cache, proxy };
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('normalizes legacy claude-sonnet-5-5 to claude-sonnet-5-6 across all validators and active config', () => {
    expect(CLAUDE_SONNET).toBe('claude-sonnet-5-6');
    expect(CLAUDE_SONNET_LEGACY).toBe('claude-sonnet-5-5');
    expect(ALLOWED_CLAUDE_MODELS.has('claude-sonnet-5-6')).toBe(true);
    expect(ALLOWED_CLAUDE_MODELS.has('claude-sonnet-5-5')).toBe(true);
    expect(isAllowedClaudeModel('claude-sonnet-5-5')).toBe(true);
    expect(isAllowedClaudeModel('claude-sonnet-5-6')).toBe(true);
    expect(isAllowedClaudeModel('claude-opus-5-6')).toBe(false);

    const cfg = validateActiveConfig({
      enabled: true,
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      freeTier: false,
      settingsGeneration: 1,
    });
    expect(cfg?.model).toBe('claude-sonnet-5-6');

    const slot = [{ lineIndex: 0, background: false, text: 'Hello', sectionHeader: false }];
    expect(
      validateTranslateRequest({
        trackId: 't1',
        slots: slot,
        targetLanguage: 'ko',
        model: 'claude-sonnet-5-5',
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: true,
      })?.model,
    ).toBe('claude-sonnet-5-6');

    expect(
      validateReadingRequest({
        trackId: 't1',
        slots: slot,
        targetLanguage: 'ko',
        model: 'claude-sonnet-5-5',
        sonnetStandIn: true,
      })?.model,
    ).toBe('claude-sonnet-5-6');

    expect(
      validateFuriganaRequest({
        trackId: 't1',
        slots: [{ lineIndex: 0, background: false, text: '世界を見る', sectionHeader: false }],
        script: 'hiragana',
        model: 'claude-sonnet-5-5',
        sonnetStandIn: true,
      })?.model,
    ).toBe('claude-sonnet-5-6');

    expect(
      validateBackgroundRequest({
        title: 'Idol',
        artist: 'YOASOBI',
        targetLanguage: 'ko',
        lyrics: ['hello'],
        model: 'claude-sonnet-5-5',
      })?.model,
    ).toBe('claude-sonnet-5-6');

    expect(
      validateExplainSongRequest({
        trackId: 't1',
        title: 'Idol',
        artist: 'YOASOBI',
        lines: ['hello'],
        targetLanguage: 'ko',
        model: 'claude-sonnet-5-5',
      })?.model,
    ).toBe('claude-sonnet-5-6');

    expect(
      validateNativeNameRequest({
        title: '발묘',
        artist: '나나호시',
        model: 'claude-sonnet-5-5',
      })?.model,
    ).toBe('claude-sonnet-5-6');
  });

  it('reuses kept claude-sonnet-5-5 cached translations, readings, furigana, backgrounds, and meanings under 5-6 without re-requesting', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('Must not call Anthropic API on legacy 5-5 cache hit');
    });
    const { cache, proxy } = setup(fetchMock);

    const slot = { lineIndex: 0, background: false, text: '世界を見る', sectionHeader: false };
    const roleHash = sha256Hex('L').slice(0, 16);

    // 1. Pre-seed legacy 5-5 translation cache
    const legacyTrKey = translationCacheKey(
      `claude\u0000claude-sonnet-5-5\u0000auto\u0000natural\u0000\u0000${roleHash}\u0000bg=0\u0000widen=1\u0000song=\u0000trk-legacy`,
      'ko',
      [slot.text],
    );
    cache.writeTranslation(
      legacyTrKey,
      { version: CACHE_VERSION, sourceLanguage: 'ja', targetLanguage: 'ko', texts: ['세계를 봐'], engine: 'claude' },
      true,
    );

    const trHit = await proxy.translate({
      trackId: 'trk-legacy',
      slots: [slot],
      targetLanguage: 'ko',
      model: CLAUDE_SONNET,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: true,
    });
    expect(trHit.ok).toBe(true);
    expect(trHit.fromCache).toBe(true);
    expect(trHit.texts).toEqual(['세계를 봐']);

    // 2. Pre-seed legacy 5-5 reading cache
    const legacyRdKey = translationCacheKey(
      `reading\u0000claude-sonnet-5-5\u0000\u0000${roleHash}\u0000song=\u0000trk-legacy`,
      'ko',
      [slot.text],
    );
    cache.writeTranslation(
      legacyRdKey,
      { version: CACHE_VERSION, sourceLanguage: 'ja', targetLanguage: 'ko', texts: ['세카이오 미루'], engine: 'claude' },
      true,
    );
    const rdHit = await proxy.reading({
      trackId: 'trk-legacy',
      slots: [slot],
      targetLanguage: 'ko',
      model: CLAUDE_SONNET,
      sonnetStandIn: true,
    });
    expect(rdHit.ok).toBe(true);
    expect(rdHit.fromCache).toBe(true);
    expect(rdHit.texts).toEqual(['세카이오 미루']);

    // 3. Pre-seed legacy 5-5 furigana cache
    const legacyFuKey = translationCacheKey(
      `furigana\u0000claude-sonnet-5-5\u0000${roleHash}\u0000song=\u0000trk-legacy`,
      'furigana-hira',
      [slot.text],
    );
    cache.writeTranslation(
      legacyFuKey,
      { version: CACHE_VERSION, sourceLanguage: 'ja', targetLanguage: 'furigana-hira', texts: ['{世界|せかい}を{見|み}る'], engine: 'claude' },
      true,
    );
    const fuHit = await proxy.furigana({
      trackId: 'trk-legacy',
      slots: [slot],
      script: 'hiragana',
      model: CLAUDE_SONNET,
      sonnetStandIn: true,
    });
    expect(fuHit.ok).toBe(true);
    expect(fuHit.fromCache).toBe(true);
    expect(fuHit.texts).toEqual(['{世界|せかい}を{見|み}る']);

    // 4. Pre-seed legacy 5-5 background cache
    const legacyBgKey = sha256Hex('idol\u0000yoasobi\u0000ko\u0000claude-sonnet-5-5\u00001\u0000\u0000').slice(0, 32);
    cache.writeBackground(legacyBgKey, {
      found: true,
      background: '기존 5.5 배경이에요.',
      notes: [],
      confidence: 'high',
      sources: ['namu.wiki'],
      at: Date.now(),
      searches: 1,
      language: 'ko',
      title: '아이돌',
    });
    const bgHit = await proxy.ensureBackground({
      title: 'Idol',
      artist: 'YOASOBI',
      targetLanguage: 'ko',
      lyrics: [slot.text],
      model: CLAUDE_SONNET,
    });
    expect(bgHit?.background).toBe('기존 5.5 배경이에요.');

    // 5. Pre-seed legacy 5-5 meaning cache
    const songHash = sha256Hex('idol\u0000yoasobi\u0000\u0000').slice(0, 16);
    const legacyMnKey = translationCacheKey(
      `meaning\u0000claude-sonnet-5-5\u0000\u0000bg=0\u0000widen=1\u0000song=${songHash}\u0000trk-legacy`,
      'ko',
      [slot.text],
    );
    cache.writeMeaning(legacyMnKey, {
      summary: '기존 5.5 요약',
      meaning: '기존 5.5 해설',
      highlights: [],
      background: '',
      backgroundSources: [],
    });
    const mnHit = await proxy.explainSong({
      trackId: 'trk-legacy',
      title: 'Idol',
      artist: 'YOASOBI',
      lines: [slot.text],
      targetLanguage: 'ko',
      model: CLAUDE_SONNET,
      songBackground: false,
    });
    expect(mnHit.kind).toBe('ready');
    if (mnHit.kind === 'ready') expect(mnHit.meaning.summary).toBe('기존 5.5 요약');

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends explicit effort and no forbidden 5-6 parameters or schema keywords on every request type', async () => {
    const captured: Array<{ effort: string; body: Record<string, unknown> }> = [];
    const responses = [
      makeClaudeResponse(JSON.stringify({ source_language: 'ja', declined_reason: '', translations: [{ i: 0, t: '세계를 봐' }] })),
      makeClaudeResponse(JSON.stringify({ source_language: 'ja', declined_reason: '', translations: [{ i: 0, t: '세카이오 미루' }] })),
      makeClaudeResponse(JSON.stringify({ source_language: 'ja', declined_reason: '', translations: [{ i: 0, t: '{世界|せかい}を{見|み}る' }] })),
      makeClaudeResponse(JSON.stringify({ found: true, background: '배경', notes: [], confidence: 'medium', sources: ['namu.wiki'], title: '' })),
      makeClaudeResponse(JSON.stringify({ summary: '요약', meaning: '해설', highlights: [] })),
      makeClaudeResponse(JSON.stringify({ found: true, title: '抜錨', artist: 'ナナホシ管弦楽団' })),
    ];
    let idx = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      captured.push({ effort: (body.output_config as { effort: string }).effort, body });
      return responses[idx++]!;
    });

    const { proxy } = setup(fetchMock);
    const slot = [{ lineIndex: 0, background: false, text: '世界を見る', sectionHeader: false }];

    await proxy.translate({ trackId: 'b1', slots: slot, targetLanguage: 'ko', model: CLAUDE_SONNET, speech: 'auto', mode: 'natural', sonnetStandIn: false });
    await proxy.reading({ trackId: 'b2', slots: slot, targetLanguage: 'ko', model: CLAUDE_SONNET, sonnetStandIn: false });
    await proxy.furigana({ trackId: 'b3', slots: slot, script: 'hiragana', model: CLAUDE_SONNET, sonnetStandIn: false });
    await proxy.ensureBackground({ title: 'S', artist: 'A', targetLanguage: 'ko', lyrics: ['x'], model: CLAUDE_SONNET });
    await proxy.explainSong({ trackId: 'b5', title: 'S', artist: 'A', lines: ['x'], targetLanguage: 'ko', model: CLAUDE_SONNET, songBackground: false });
    await proxy.nativeName({ title: '발묘', artist: '나나호시', model: CLAUDE_SONNET });

    expect(captured).toHaveLength(6);
    const expectedEfforts = ['medium', 'medium', 'medium', 'medium', 'medium', 'low'];
    captured.forEach((item, i) => {
      expect(item.body.model).toBe('claude-sonnet-5-6');
      assertValidClaude56Body(item.body, expectedEfforts[i]!);
    });
    // Claude background research raises max_tokens to 8_000 (while Gemini keeps 4_000)
    expect(captured[3]!.body.max_tokens).toBe(8_000);
  });

  it('keeps Gemini background research maxOutputTokens at 4000 while Claude uses 8000', async () => {
    let geminiBody: Record<string, unknown> | null = null;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      geminiBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      found: true,
                      background: 'Gemini 배경',
                      notes: [],
                      confidence: 'medium',
                      sources: [],
                      title: '',
                    }),
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40 },
        }),
        { status: 200 },
      );
    });

    const { store, proxy } = setup(fetchMock);
    const saved = store.saveApiKey(['AIza', 'SyTestGeminiKey12345678901234567890'].join(''), 'gemini');
    expect(saved.ok).toBe(true);
    proxy.setActiveConfig({
      enabled: true,
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      freeTier: false,
      settingsGeneration: 1,
    });

    await proxy.ensureBackground({
      title: 'Gemini Song',
      artist: 'Artist',
      targetLanguage: 'ko',
      lyrics: ['hello'],
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const genCfg = (geminiBody as { generationConfig?: { maxOutputTokens?: number } } | null)?.generationConfig;
    // Gemini keeps base 4_000 (+ 1_024 LOW thinking headroom = 5_024), not Claude's 8_000
    expect(genCfg?.maxOutputTokens).toBe(4_000 + 1_024);
  });

  it('discards HTTP 200 schema_enforcement_failed without showing, caching, or resending while still counting usage', async () => {
    const fetchMock = vi.fn(async () =>
      makeClaudeResponse(
        JSON.stringify({ source_language: 'ja', declined_reason: '', translations: [{ i: 0, t: '버려야 할 답' }] }),
        { stopReason: 'schema_enforcement_failed', inputTokens: 250, outputTokens: 70 },
      ),
    );
    const { proxy, usage, diagnostics } = setup(fetchMock);
    const slot = [{ lineIndex: 0, background: false, text: '世界を見る', sectionHeader: false }];

    const res = await proxy.translate({
      trackId: 'tr-sef',
      slots: slot,
      targetLanguage: 'ko',
      model: CLAUDE_SONNET,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: false,
    });

    expect(res.ok).toBe(false);
    expect(res.failure).toBe('BAD_ANSWER');
    expect(res.texts).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Usage counted despite schema enforcement failure
    const snap = usage.snapshot();
    expect(snap.inputByModel['claude-sonnet-5-6']).toBe(250);
    expect(snap.outputByModel['claude-sonnet-5-6']).toBe(70);

    // Diagnostics recorded cleanly
    const diag = diagnostics.list()[0]!;
    expect(diag.stopReason).toBe('schema_enforcement_failed');
    expect(diag.detail).toBe('schema_enforcement_failed');
    expect(diag.failure).toBe('BAD_ANSWER');

    // Never cached
    const cacheOnly = await proxy.translate({
      trackId: 'tr-sef',
      slots: slot,
      targetLanguage: 'ko',
      model: CLAUDE_SONNET,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: false,
      cacheOnly: true,
    });
    expect(cacheOnly.ok).toBe(false);
  });

  it('handles cryptanalysis and unknown refusal categories cleanly, and Haiku refusal stands in with Sonnet 5-6', async () => {
    const modelsSent: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      modelsSent.push(body.model);
      if (modelsSent.length === 1) {
        return makeClaudeResponse('', { stopReason: 'refusal', stopCategory: 'cryptanalysis' });
      }
      if (modelsSent.length === 2) {
        return makeClaudeResponse(
          JSON.stringify({ source_language: 'en', declined_reason: '', translations: [{ i: 0, t: '안녕' }] }),
        );
      }
      return makeClaudeResponse('', { stopReason: 'refusal', stopCategory: 'unlisted_future_category' });
    });

    const { proxy, diagnostics } = setup(fetchMock);
    const res = await proxy.translate({
      trackId: 'tr-refusal-standin',
      slots: [{ lineIndex: 0, background: false, text: 'Hello', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: true,
    });

    expect(res.ok).toBe(true);
    expect(res.sonnetStandIn).toBe(true);
    expect(modelsSent).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-6']);
    expect(diagnostics.list().find((d) => d.failure === 'REFUSAL')?.detail).toBe('cryptanalysis');

    // Unknown refusal category does not break parsing and maps to refusal_other
    const unknownRefusal = await proxy.translate({
      trackId: 'tr-refusal-unknown',
      slots: [{ lineIndex: 0, background: false, text: 'Hello', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_SONNET,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: false,
    });
    expect(unknownRefusal.ok).toBe(false);
    expect(unknownRefusal.failure).toBe('REFUSAL');
    expect(diagnostics.list()[0]?.detail).toBe('refusal_other');
  });

  it('handles modelGone for both 5-5 and 5-6 and preserves legacy 5-5 diagnostics entries on disk load', () => {
    expect(isModelGoneResponse(404, '{"error":{"type":"not_found_error","message":"model: claude-sonnet-5-6"}}')).toBe(true);
    expect(isModelGoneResponse(404, '{"error":{"type":"not_found_error","message":"model: claude-sonnet-5-5"}}')).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), 'griffin-diag55-'));
    dirs.push(dir);
    const diagPath = join(dir, 'diag.json');
    writeFileSync(
      diagPath,
      JSON.stringify([
        {
          at: 1700000000000,
          purpose: 'translate',
          model: 'claude-sonnet-5-5',
          failure: null,
          httpCode: 200,
          stopReason: 'end_turn',
          elapsedMs: 1200,
          linesAsked: 10,
          linesGot: 10,
          inputTokens: 500,
          outputTokens: 200,
          searches: null,
          cacheRead: null,
          cacheWrite: null,
          detail: null,
        },
      ]),
    );
    const log = new ClaudeDiagnosticsLog(diagPath);
    const entries = log.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.model).toBe('claude-sonnet-5-5');
  });
});
