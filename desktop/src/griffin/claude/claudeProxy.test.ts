import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeLyricsCache } from './claudeCache';
import { ClaudeDiagnosticsLog } from './claudeDiagnostics';
import {
  CLAUDE_API_VERSION,
  ClaudeProxy,
  isModelGoneResponse,
  parseTranslation,
  validateActiveConfig,
  validateExplainSongRequest,
  validateFuriganaRequest,
  validateTranslateRequest,
  type FetchLike,
} from './claudeProxy';
import { ClaudeKeyStore, type SafeStorageLike } from './claudeStore';
import {
  CLAUDE_HAIKU,
  CLAUDE_SONNET,
  ClaudeUsageTracker,
  GEMINI_35_FLASH_LITE,
  GEMINI_4_NEON,
  GEMINI_FLASH_LITE,
  GEMINI_HELIUM,
  GEMINI_LEGACY_25_FLASH,
} from './claudeUsage';

const memoryCrypto: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(`ENC:${s}`, 'utf8'),
  decryptString: (b) => b.toString('utf8').replace(/^ENC:/, ''),
};

function messageResponse(
  text: string,
  opts: {
    status?: number;
    stopReason?: string;
    inputTokens?: number;
    outputTokens?: number;
    cacheRead?: number;
    cacheWrite?: number;
    searches?: number;
  } = {},
): Response {
  const payload = {
    stop_reason: opts.stopReason ?? 'end_turn',
    content: [{ type: 'text', text }],
    usage: {
      input_tokens: opts.inputTokens ?? 100,
      output_tokens: opts.outputTokens ?? 50,
      ...(opts.cacheRead ? { cache_read_input_tokens: opts.cacheRead } : {}),
      ...(opts.cacheWrite ? { cache_creation_input_tokens: opts.cacheWrite } : {}),
      ...(opts.searches ? { server_tool_use: { web_search_requests: opts.searches } } : {}),
    },
  };
  return new Response(JSON.stringify(payload), { status: opts.status ?? 200 });
}

describe('ClaudeProxy (IndexedAnswerTest + ClaudeKeyRejectionTest + ClaudeModelGoneTest + Proxy flows)', () => {
  const dirs: string[] = [];

  function setup(fetchImpl: FetchLike, opts: { now?: () => number; initialEnabled?: boolean; timeoutMs?: number } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-claude-proxy-'));
    dirs.push(dir);
    const store = new ClaudeKeyStore({ filePath: join(dir, 'keys.json'), crypto: memoryCrypto });
    store.setApiKey('sk-ant-test-key-123456');
    const usage = new ClaudeUsageTracker({ filePath: null, monthProvider: () => '2026-12' });
    const diagnostics = new ClaudeDiagnosticsLog(join(dir, 'diag.json'));
    const cache = new ClaudeLyricsCache(join(dir, 'cache'));
    const proxy = new ClaudeProxy({
      store,
      usage,
      diagnostics,
      cache,
      fetchImpl,
      now: opts.now,
      timeoutMs: opts.timeoutMs,
      cooldownMs: 60_000,
      initialEnabled: opts.initialEnabled ?? true,
    });
    return { dir, store, usage, diagnostics, cache, proxy };
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // ---- IndexedAnswerTest.kt parity -----------------------------------------
  describe('parseTranslation (IndexedAnswerTest parity)', () => {
    const sources = ["I don't know", 'what you want from me', 'Hope'];

    it('takes one item per line in INDEXED shape', () => {
      const r = parseTranslation(
        '{"source_language":"en","declined_reason":"","translations":[{"i":0,"t":"몰라"},{"i":1,"t":"네가 원하는 게 뭔지"},{"i":2,"t":"희망"}]}',
        sources,
        'INDEXED',
      );
      expect(r.value?.translations).toEqual(['몰라', '네가 원하는 게 뭔지', '희망']);
      expect(r.failure).toBeNull();
    });

    it('joins a line split into two items with the same index', () => {
      const r = parseTranslation(
        '{"source_language":"en","declined_reason":"","translations":[{"i":0,"t":"몰라"},{"i":1,"t":"네가 원하는 게"},{"i":1,"t":"뭔지"},{"i":2,"t":"희망"}]}',
        sources,
        'INDEXED',
      );
      expect(r.value?.translations).toEqual(['몰라', '네가 원하는 게 뭔지', '희망']);
    });

    it('places out-of-order items under their own index', () => {
      const r = parseTranslation(
        '{"source_language":"en","declined_reason":"","translations":[{"i":2,"t":"희망"},{"i":0,"t":"몰라"},{"i":1,"t":"뭔지"}]}',
        sources,
        'INDEXED',
      );
      expect(r.value?.translations).toEqual(['몰라', '뭔지', '희망']);
    });

    it('reports LINE_MISMATCH on missing or out-of-range index', () => {
      const missing = parseTranslation(
        '{"source_language":"en","declined_reason":"","translations":[{"i":0,"t":"몰라"},{"i":2,"t":"희망"}]}',
        sources,
        'INDEXED',
      );
      expect(missing.value).toBeNull();
      expect(missing.failure).toBe('LINE_MISMATCH');

      const pastEnd = parseTranslation(
        '{"source_language":"en","declined_reason":"","translations":[{"i":0,"t":"a"},{"i":1,"t":"b"},{"i":2,"t":"c"},{"i":3,"t":"d"}]}',
        sources,
        'INDEXED',
      );
      expect(pastEnd.failure).toBe('LINE_MISMATCH');
    });

    it('reads ARRAY and KEYED shapes as well', () => {
      const arr = parseTranslation(
        '{"source_language":"en","declined_reason":"","translations":["몰라","뭔지","희망"]}',
        sources,
        'ARRAY',
      );
      expect(arr.value?.translations).toEqual(['몰라', '뭔지', '희망']);

      const keyed = parseTranslation(
        '{"source_language":"en","declined_reason":"","translations":{"0":"몰라","1":"뭔지","2":"희망"}}',
        sources,
        'KEYED',
      );
      expect(keyed.value?.translations).toEqual(['몰라', '뭔지', '희망']);
    });
  });

  // ---- ClaudeModelGoneTest.kt parity ---------------------------------------
  it('detects MODEL_GONE only on HTTP 404 naming a model', () => {
    expect(
      isModelGoneResponse(
        404,
        '{"type":"error","error":{"type":"not_found_error","message":"model: claude-haiku-5-5"}}',
      ),
    ).toBe(true);
    expect(
      isModelGoneResponse(404, '{"type":"error","error":{"type":"not_found_error","message":"Not found"}}'),
    ).toBe(false);
    expect(
      isModelGoneResponse(400, '{"type":"error","error":{"type":"invalid_request_error","message":"model: bad"}}'),
    ).toBe(false);
    expect(isModelGoneResponse(500, 'model')).toBe(false);
  });

  // ---- Haiku REFUSAL -> Sonnet stand-in ------------------------------------
  it('falls back once from Haiku REFUSAL to Sonnet stand-in and caches the result', async () => {
    const modelsSent: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers['anthropic-version']).toBe(CLAUDE_API_VERSION);
      const body = JSON.parse(String(init?.body));
      modelsSent.push(body.model);
      // Prompt caching header on system block
      expect(Array.isArray(body.system)).toBe(true);
      expect(body.system[0].cache_control).toEqual({ type: 'ephemeral' });

      if (body.model === CLAUDE_HAIKU) {
        return messageResponse('', { stopReason: 'refusal', inputTokens: 100, outputTokens: 10 });
      }
      return messageResponse(
        JSON.stringify({
          source_language: 'ja',
          declined_reason: '',
          translations: [{ i: 0, t: '안녕 세상' }],
        }),
        { inputTokens: 200, outputTokens: 30, cacheWrite: 400 },
      );
    });

    const { proxy, usage } = setup(fetchMock);
    const res = await proxy.translate({
      trackId: 'tr1',
      slots: [{ lineIndex: 0, background: false, text: 'こんにちは世界', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: true,
    });

    expect(res.ok).toBe(true);
    expect(res.sonnetStandIn).toBe(true);
    expect(res.texts).toEqual(['안녕 세상']);
    expect(modelsSent).toEqual([CLAUDE_HAIKU, CLAUDE_SONNET]);
    expect(usage.snapshot().inputTokens).toBe(300);

    // Second call hits cache without network call
    const cached = await proxy.translate({
      trackId: 'tr1',
      slots: [{ lineIndex: 0, background: false, text: 'こんにちは世界', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: true,
    });
    expect(cached.ok).toBe(true);
    expect(cached.fromCache).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // ---- 401/403/credit balance rejection & 404 model gone -------------------
  it('rejects key on 401 and credit-balance 400, and sets modelGone on 404 model error', async () => {
    const fetch401 = vi.fn(async () => new Response('{"error":{"type":"authentication_error","message":"invalid x-api-key"}}', { status: 401 }));
    const env1 = setup(fetch401);
    const r1 = await env1.proxy.translate({
      trackId: 't401',
      slots: [{ lineIndex: 0, background: false, text: 'Hello', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: false,
    });
    expect(r1.ok).toBe(false);
    expect(r1.failure).toBe('KEY_REJECTED');
    expect(env1.store.getStatus().keyRejected).toBe(true);

    // Subsequent call must NOT hit network while key is rejected
    const r1b = await env1.proxy.translate({
      trackId: 't401',
      slots: [{ lineIndex: 0, background: false, text: 'Hello', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: false,
    });
    expect(r1b.failure).toBe('KEY_REJECTED');
    expect(fetch401).toHaveBeenCalledTimes(1);

    // Credit balance 400 -> NO_CREDIT + keyRejected
    const fetchCredit = vi.fn(
      async () =>
        new Response('{"error":{"type":"invalid_request_error","message":"Your credit balance is too low"}}', {
          status: 400,
        }),
    );
    const env2 = setup(fetchCredit);
    const r2 = await env2.proxy.translate({
      trackId: 't400',
      slots: [{ lineIndex: 0, background: false, text: 'Hello', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: false,
    });
    expect(r2.failure).toBe('NO_CREDIT');
    expect(env2.store.getStatus().keyRejected).toBe(true);

    // 404 model gone
    const fetch404 = vi.fn(
      async () =>
        new Response('{"error":{"type":"not_found_error","message":"model: claude-haiku-5-5"}}', {
          status: 404,
        }),
    );
    const env3 = setup(fetch404);
    const r3 = await env3.proxy.translate({
      trackId: 't404',
      slots: [{ lineIndex: 0, background: false, text: 'Hello', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: false,
    });
    expect(r3.failure).toBe('MODEL_GONE');
    expect(env3.store.getStatus().modelGone).toBe(true);
  });

  // ---- 429 / 529 60s cooldown ----------------------------------------------
  it('enforces a 60s cooldown after 429 or 529 and resumes once cooldown expires', async () => {
    let clock = 1_000_000;
    let callCount = 0;
    const fetchMock = vi.fn(async () => {
      callCount++;
      if (callCount === 1) return new Response('{"error":{"type":"rate_limit_error","message":"slow down"}}', { status: 429 });
      return messageResponse(
        JSON.stringify({ source_language: 'en', declined_reason: '', translations: [{ i: 0, t: '안녕' }] }),
      );
    });

    const { proxy } = setup(fetchMock, { now: () => clock });
    const req = {
      trackId: 't429',
      slots: [{ lineIndex: 0, background: false, text: 'Hello', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU as typeof CLAUDE_HAIKU,
      speech: 'auto' as const,
      mode: 'natural' as const,
      sonnetStandIn: false,
    };

    const first = await proxy.translate(req);
    expect(first.failure).toBe('RATE_LIMIT');

    clock += 30_000;
    const cooling = await proxy.translate(req);
    expect(cooling.failure).toBe('COOLDOWN');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    clock += 31_000;
    const recovered = await proxy.translate(req);
    expect(recovered.ok).toBe(true);
    expect(recovered.texts).toEqual(['안녕']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // ---- Song background wiki pass -> widenWhenMissing 2nd pass --------------
  it('searches wikis first and widens to full web on miss when widenWhenMissing is enabled', async () => {
    const toolPayloads: unknown[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      toolPayloads.push(body.tools);
      if (toolPayloads.length === 1) {
        return messageResponse(
          JSON.stringify({ found: false, background: '', notes: [], title: '', confidence: 'low', sources: [] }),
          { searches: 1 },
        );
      }
      return messageResponse(
        JSON.stringify({
          found: true,
          background: 'Vocaloid rock track about setting sail.',
          notes: [{ phrase: '抜錨', meaning: 'weighing anchor' }],
          title: '발묘',
          confidence: 'medium',
          sources: ['namu.wiki'],
        }),
        { searches: 2 },
      );
    });

    const { proxy, usage } = setup(fetchMock);
    const bg = await proxy.ensureBackground({
      title: '抜錨 / ナナホシ管弦楽団',
      artist: '월피스 카터',
      targetLanguage: 'ko',
      lyrics: ['抜錨を見て'],
      widenWhenMissing: true,
    });

    expect(bg?.found).toBe(true);
    expect(bg?.title).toBe('발묘');
    expect(bg?.searches).toBe(3);
    expect(toolPayloads).toHaveLength(2);
    expect((toolPayloads[0] as Array<Record<string, unknown>>)[0]?.allowed_domains).toEqual([
      'namu.wiki',
      'wikipedia.org',
      'vocadb.net',
    ]);
    expect((toolPayloads[1] as Array<Record<string, unknown>>)[0]?.allowed_domains).toBeUndefined();
    expect(usage.snapshot().estimatedUsd).toBeGreaterThan(0.02);
  });

  // ---- Diagnostics privacy check -------------------------------------------
  it('redacts any accidental API key strings in diagnostics, sets redirect: manual, and handles nativeName', async () => {
    const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      return messageResponse(JSON.stringify({ found: true, title: '抜錨', artist: 'ナナホシ管弦楽団' }));
    });
    const { proxy, diagnostics } = setup(fetchMock);
    const res = await proxy.nativeName({ title: '발묘', artist: '나나호시 관현악단' });
    expect(res).toEqual({ kind: 'found', title: '抜錨', artist: 'ナナホシ管弦楽団' });

    diagnostics.record({
      at: Date.now(),
      purpose: 'translate',
      model: 'claude-haiku-5-5',
      failure: 'ERROR',
      httpCode: 500,
      stopReason: null,
      elapsedMs: 10,
      linesAsked: 1,
      linesGot: null,
      inputTokens: null,
      outputTokens: null,
      searches: null,
      cacheRead: null,
      cacheWrite: null,
      detail: 'upstream echoed sk-ant-api03-SECRET.VALUE+1234',
    });

    const entries = diagnostics.list();
    expect(entries.length).toBe(2);
    expect(JSON.stringify(entries)).not.toContain('sk-ant-');
    expect(entries[0]?.detail).toBeNull();
  });

  // ---- P1-1: Claude disabled allows cache hits only, never sends paid API calls ----
  it('blocks outbound requests across translate, furigana, background, and explainSong when Claude is disabled while still serving cache hits (P1-1)', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (JSON.stringify(body.system).includes('furigana')) {
        return messageResponse(
          JSON.stringify({
            source_language: 'ja',
            declined_reason: '',
            translations: [{ i: 0, t: '{抜錨|ばつびょう}を{見|み}て' }],
          }),
        );
      }
      return messageResponse(
        JSON.stringify({
          summary: '출항의 각오를 담은 곡이에요.',
          meaning: '새로운 항해를 떠나는 마음을 담았어요.',
          highlights: [{ line: '抜錨を見て', note: '닻을 올린다는 뜻이에요.' }],
        }),
      );
    });

    const { proxy } = setup(fetchMock);
    const furiReq = {
      trackId: 'ja-furi-1',
      slots: [{ lineIndex: 0, background: false, text: '抜錨を見て', sectionHeader: false }],
      script: 'hiragana' as const,
      model: CLAUDE_HAIKU as typeof CLAUDE_HAIKU,
      sonnetStandIn: false,
    };
    const meaningReq = {
      trackId: 'ja-mean-1',
      title: '抜錨',
      artist: 'ナナホシ管弦楽団',
      lines: ['抜錨を見て', '風に乗ろう'],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU as typeof CLAUDE_HAIKU,
    };

    // Cache miss while disabled -> zero outbound calls
    const missFuri = await proxy.furigana({ ...furiReq, claudeEnabled: false });
    expect(missFuri.ok).toBe(false);
    const missMeaning = await proxy.explainSong({ ...meaningReq, claudeEnabled: false });
    expect(missMeaning).toEqual({ kind: 'disabled' });
    const missBg = await proxy.ensureBackground({
      title: '抜錨',
      artist: 'ナナホシ管弦楽団',
      targetLanguage: 'ko',
      lyrics: ['抜錨を見て'],
      claudeEnabled: false,
    });
    expect(missBg).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Populate cache while enabled
    const liveFuri = await proxy.furigana({ ...furiReq, claudeEnabled: true });
    expect(liveFuri.ok).toBe(true);
    const liveMeaning = await proxy.explainSong({ ...meaningReq, claudeEnabled: true });
    expect(liveMeaning.kind).toBe('ready');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Disable globally in Main -> cache hits still succeed, fresh/uncached never call API
    proxy.setEnabled(false);
    const cachedFuri = await proxy.furigana({ ...furiReq, claudeEnabled: true, fresh: true });
    expect(cachedFuri.ok).toBe(true);
    expect(cachedFuri.fromCache).toBe(true);
    const cachedMeaning = await proxy.explainSong({ ...meaningReq, claudeEnabled: true, fresh: true });
    expect(cachedMeaning.kind).toBe('ready');
    const uncachedTranslate = await proxy.translate({
      trackId: 'new-track',
      slots: [{ lineIndex: 0, background: false, text: 'Hello world', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: false,
      claudeEnabled: true,
    });
    expect(uncachedTranslate.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // ---- P1-3: Concurrent deduplication, serialized budget check, and 429 cooldown ----
  it('deduplicates identical in-flight requests and serializes outbound budget & 429 cooldown checks (P1-3)', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let calls = 0;

    const fetchMock = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        await firstGate;
        // Consume 50,000 output tokens on Sonnet ($0.50) to reach the $0.50 budget limit
        return messageResponse(
          JSON.stringify({ source_language: 'en', declined_reason: '', translations: [{ i: 0, t: '첫번째' }] }),
          { inputTokens: 100, outputTokens: 50_000 },
        );
      }
      return messageResponse(
        JSON.stringify({ source_language: 'en', declined_reason: '', translations: [{ i: 0, t: '두번째' }] }),
      );
    });

    const { proxy, usage } = setup(fetchMock);
    usage.setMonthlyLimitUsd(0.5);

    const reqA = {
      trackId: 'dedupe-a',
      slots: [{ lineIndex: 0, background: false, text: 'First song', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_SONNET as typeof CLAUDE_SONNET,
      speech: 'auto' as const,
      mode: 'natural' as const,
      sonnetStandIn: false,
    };
    const reqB = {
      ...reqA,
      trackId: 'dedupe-b',
      slots: [{ lineIndex: 0, background: false, text: 'Second song', sectionHeader: false }],
    };

    // Launch two identical reqA + one distinct reqB concurrently
    const pA1 = proxy.translate(reqA);
    const pA2 = proxy.translate(reqA);
    const pB = proxy.translate(reqB);
    releaseFirst();

    const [rA1, rA2, rB] = await Promise.all([pA1, pA2, pB]);
    expect(rA1.ok).toBe(true);
    expect(rA2.ok).toBe(true);
    expect(rA2.texts).toEqual(['첫번째']);
    // reqB must see the updated spend from reqA and fail with BUDGET without hitting network
    expect(rB.ok).toBe(false);
    expect(rB.failure).toBe('BUDGET');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Also verify 429 cooldown blocks queued concurrent request
    let release429!: () => void;
    const gate429 = new Promise<void>((r) => {
      release429 = r;
    });
    const fetch429 = vi.fn(async () => {
      await gate429;
      return new Response('{"error":{"type":"rate_limit_error","message":"limit"}}', { status: 429 });
    });
    const env2 = setup(fetch429);
    const q1 = env2.proxy.translate(reqA);
    const q2 = env2.proxy.translate(reqB);
    release429();
    const [res1, res2] = await Promise.all([q1, q2]);
    expect(res1.failure).toBe('RATE_LIMIT');
    expect(res2.failure).toBe('COOLDOWN');
    expect(fetch429).toHaveBeenCalledTimes(1);
  });

  // ---- P1-4: Never leak raw upstream error body, echoed lyrics, or exception text into diagnostics ----
  it('redacts and strips raw upstream error bodies, echoed lyrics, and exception messages from diagnostics (P1-4)', async () => {
    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              type: 'invalid_request_error',
              message: 'Echoed copyrighted lyric: 抜錨を見て SECRET_BODY_TOKEN',
            },
          }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        messageResponse(
          JSON.stringify({
            source_language: 'ja',
            declined_reason: 'Cannot translate copyrighted text 抜錨を見て',
            translations: [],
          }),
        ),
      )
      .mockRejectedValueOnce(new Error('ECONNRESET leaking Bearer supersecrettoken12345 抜錨を見て'));

    const { proxy, diagnostics } = setup(fetchMock);
    const baseReq = {
      trackId: 'diag-leak',
      slots: [{ lineIndex: 0, background: false, text: '抜錨を見て', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU as typeof CLAUDE_HAIKU,
      speech: 'auto' as const,
      mode: 'natural' as const,
      sonnetStandIn: false,
      fresh: true,
    };

    await proxy.translate(baseReq);
    await proxy.translate({ ...baseReq, trackId: 'diag-leak-2' });
    await proxy.translate({ ...baseReq, trackId: 'diag-leak-3' });

    const serialized = JSON.stringify(diagnostics.list());
    expect(serialized).not.toContain('抜錨を見て');
    expect(serialized).not.toContain('SECRET_BODY_TOKEN');
    expect(serialized).not.toContain('supersecrettoken12345');
    expect(serialized).not.toContain('ECONNRESET');
    expect(diagnostics.list().map((e) => e.detail)).toEqual([
      'network_error',
      'declined_by_model',
      'invalid_request_error',
    ]);
  });

  // ---- P2-1: Strict Claude IPC/Proxy input validation ----
  it('strictly validates model allowlist, payload shape, string limits, and array bounds (P2-1)', async () => {
    const fetchMock = vi.fn();
    const { proxy } = setup(fetchMock);

    expect(
      validateTranslateRequest({
        trackId: 't1',
        slots: [{ lineIndex: 0, background: false, text: 'hi', sectionHeader: false }],
        targetLanguage: 'ko',
        model: 'claude-opus-5-5', // unsupported model
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      }),
    ).toBeNull();

    expect(
      validateTranslateRequest({
        trackId: 't1',
        slots: Array.from({ length: 501 }, (_, i) => ({
          lineIndex: i,
          background: false,
          text: 'x',
          sectionHeader: false,
        })),
        targetLanguage: 'ko',
        model: CLAUDE_HAIKU,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      }),
    ).toBeNull();

    expect(
      validateFuriganaRequest({
        trackId: 't1',
        slots: [{ lineIndex: 0, background: false, text: '抜錨', sectionHeader: false }],
        script: 'katakana', // invalid script
        model: CLAUDE_HAIKU,
        sonnetStandIn: false,
      }),
    ).toBeNull();

    expect(
      validateExplainSongRequest({
        trackId: 't1',
        title: 'A'.repeat(301),
        artist: 'B',
        lines: ['line'],
        targetLanguage: 'ko',
        model: CLAUDE_HAIKU,
      }),
    ).toBeNull();

    const badRes = await proxy.translate({
      trackId: 't1',
      slots: [{ lineIndex: 0, background: false, text: 'hello', sectionHeader: false }],
      targetLanguage: 'ko',
      model: 'evil-model' as typeof CLAUDE_HAIKU,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: false,
    });
    expect(badRes).toEqual({ ok: false, failure: 'BAD_REQUEST' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ---- P2-5: Complete cache keys across model, listenerInstructions, locale, and lyrics hash ----
  it('keys translation, background, and meaning caches by model, listenerInstructions, locale, and lyrics text (P2-5)', async () => {
    let callNum = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      callNum++;
      const body = JSON.parse(String(init?.body));
      const system = String(body.system);
      if (system.includes('You research one song')) {
        const lang = system.includes('(ko)') ? 'ko' : 'en';
        return messageResponse(
          JSON.stringify({
            found: true,
            background: `Background in ${lang} #${callNum}`,
            notes: [],
            title: '',
            confidence: 'high',
            sources: ['wikipedia.org'],
          }),
        );
      }
      if (system.includes('short, insightful song explanations')) {
        return messageResponse(
          JSON.stringify({
            summary: `Summary #${callNum}`,
            meaning: `Meaning #${callNum}`,
            highlights: [],
          }),
        );
      }
      return messageResponse(
        JSON.stringify({
          source_language: 'en',
          declined_reason: '',
          translations: [{ i: 0, t: `Tr #${callNum} (${body.model})` }],
        }),
      );
    });

    const { proxy } = setup(fetchMock);

    // 1. Model & listenerInstructions must not collide in translate cache
    const baseTr = {
      trackId: 'k1',
      slots: [{ lineIndex: 0, background: false, text: 'Hello world', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU as typeof CLAUDE_HAIKU,
      speech: 'auto' as const,
      mode: 'natural' as const,
      sonnetStandIn: false,
    };
    const trHaiku = await proxy.translate(baseTr);
    const trSonnet = await proxy.translate({ ...baseTr, model: CLAUDE_SONNET });
    const trCustom = await proxy.translate({ ...baseTr, listenerInstructions: 'use poetic tone' });
    expect(trHaiku.texts).not.toEqual(trSonnet.texts);
    expect(trHaiku.texts).not.toEqual(trCustom.texts);
    expect(trSonnet.fromCache).toBe(false);
    expect(trCustom.fromCache).toBe(false);

    // 2. Background cache must separate targetLanguage ('ko' vs 'en')
    const bgKo = await proxy.ensureBackground({
      title: 'Song X',
      artist: 'Artist Y',
      targetLanguage: 'ko',
      lyrics: ['line 1'],
    });
    const bgEn = await proxy.ensureBackground({
      title: 'Song X',
      artist: 'Artist Y',
      targetLanguage: 'en',
      lyrics: ['line 1'],
    });
    expect(bgKo?.background).toContain('in ko');
    expect(bgEn?.background).toContain('in en');

    // 3. Meaning cache must separate changed lyrics text for the same trackId
    const m1 = await proxy.explainSong({
      trackId: 'same-id',
      title: 'Song X',
      artist: 'Artist Y',
      lines: ['Original lyric line'],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
    });
    const m2 = await proxy.explainSong({
      trackId: 'same-id',
      title: 'Song X',
      artist: 'Artist Y',
      lines: ['Corrected lyric line'],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
    });
    expect(m1.kind === 'ready' && m2.kind === 'ready').toBe(true);
    if (m1.kind === 'ready' && m2.kind === 'ready') {
      expect(m1.meaning.summary).not.toBe(m2.meaning.summary);
    }
  });

  it('defaults Main claudeEnabled to false until synced and reconstructs allowlisted diagnostics on write & disk load (A2, B7)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-claude-a2-'));
    dirs.push(dir);
    const diagPath = join(dir, 'diag.json');
    // Seed disk with tampered legacy diagnostics containing arbitrary stopReason, arbitrary detail, and extra secret fields
    writeFileSync(
      diagPath,
      JSON.stringify([
        {
          at: 1000,
          purpose: 'translate',
          model: CLAUDE_HAIKU,
          failure: 'BAD_ANSWER',
          httpCode: 200,
          stopReason: 'sk-ant-leaked-stop-reason',
          elapsedMs: 42,
          linesAsked: 1,
          linesGot: 0,
          inputTokens: 10,
          outputTokens: 5,
          searches: 0,
          cacheRead: 0,
          cacheWrite: 0,
          detail: 'raw upstream lyric leak https://secret.example/?token=abc',
          extraSecretField: 'MUST_BE_STRIPPED',
        },
      ]),
    );

    const store = new ClaudeKeyStore({ filePath: join(dir, 'keys.json'), crypto: memoryCrypto });
    store.setApiKey('sk-ant-test-key-123456');
    const usage = new ClaudeUsageTracker({ filePath: null, monthProvider: () => '2026-12' });
    const diagnostics = new ClaudeDiagnosticsLog(diagPath);
    const cache = new ClaudeLyricsCache(join(dir, 'cache'));
    const fetchMock = vi.fn<FetchLike>(async () =>
      messageResponse(
        JSON.stringify({ source_language: 'en', declined_reason: '', translations: [{ i: 0, t: '안녕' }] }),
        { stopReason: 'arbitrary-upstream-stop-secret' },
      ),
    );
    // Main default-off: omit initialEnabled -> must default to false!
    const proxy = new ClaudeProxy({ store, usage, diagnostics, cache, fetchImpl: fetchMock });
    expect(proxy.isEnabled()).toBe(false);

    const blocked = await proxy.translate({
      trackId: 't-default-off',
      slots: [{ lineIndex: 0, background: false, text: 'Hello', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: false,
    });
    expect(blocked.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // Disk-loaded diagnostics must strip extra fields, arbitrary detail, and arbitrary stopReason
    const loaded = diagnostics.list();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.stopReason).toBe('unknown_stop_reason');
    expect(loaded[0]!.detail).toBeNull();
    expect('extraSecretField' in loaded[0]!).toBe(false);

    // Enable proxy -> outbound write also allowlists stop_reason to 'unknown_stop_reason'
    proxy.setEnabled(true);
    const okRes = await proxy.translate({
      trackId: 't-default-off',
      slots: [{ lineIndex: 0, background: false, text: 'Hello', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: false,
    });
    expect(okRes.ok).toBe(true);
    expect(diagnostics.list()[0]!.stopReason).toBe('unknown_stop_reason');
    expect(JSON.stringify(diagnostics.list())).not.toContain('arbitrary-upstream-stop-secret');
    expect(JSON.stringify(diagnostics.list())).not.toContain('MUST_BE_STRIPPED');
  });

  it('separates persistent cache and in-flight dedupe by slot role, songBackground, widenWhenMissing, and song context (B7)', async () => {
    let call = 0;
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ content: string }>; system: unknown };
      const sys = typeof body.system === 'string' ? body.system : JSON.stringify(body.system);
      if (sys.includes('Look up brief')) {
        return messageResponse(
          JSON.stringify({
            found: true,
            background: 'Real song backstory.',
            notes: [],
            confidence: 'high',
            sources: ['wikipedia.org'],
            title: '',
          }),
        );
      }
      call++;
      return messageResponse(
        JSON.stringify({
          source_language: 'en',
          declined_reason: '',
          translations: [{ i: 0, t: `Result #${call}` }],
        }),
      );
    });

    const { proxy } = setup(fetchMock);
    const base = {
      trackId: 'b7-track',
      song: { trackId: 'b7-track', title: 'Song A', artist: 'Artist A' },
      slots: [{ lineIndex: 0, background: false, text: 'Same line', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU as typeof CLAUDE_HAIKU,
      speech: 'auto' as const,
      mode: 'natural' as const,
      sonnetStandIn: false,
      songBackground: false,
      widenWhenMissing: false,
    };

    const rPlain = await proxy.translate(base);
    // 1) Turning songBackground ON must NOT return the songBackground=false cached translation
    const rWithBg = await proxy.translate({ ...base, songBackground: true });
    expect(rWithBg.fromCache).toBe(false);
    expect(rWithBg.texts).not.toEqual(rPlain.texts);

    // 2) Turning widenWhenMissing ON must NOT collide with widenWhenMissing=false
    const rWiden = await proxy.translate({ ...base, songBackground: true, widenWhenMissing: true });
    expect(rWiden.fromCache).toBe(false);

    // 3) Changing slot role (lyric -> backing/section) must NOT collide
    const rBacking = await proxy.translate({
      ...base,
      slots: [{ lineIndex: 0, background: true, text: 'Same line', sectionHeader: false }],
    });
    expect(rBacking.fromCache).toBe(false);

    // 4) Changing normalized song context must NOT collide
    const rOtherSong = await proxy.translate({
      ...base,
      song: { trackId: 'b7-track', title: 'Song B', artist: 'Artist B' },
    });
    expect(rOtherSong.fromCache).toBe(false);
  });

  it('uses one canonical widenWhenMissing default (true) across validation, translate, explainSong, and background caches (P2-5 / B7)', async () => {
    let bgCalls = 0;
    let trCalls = 0;
    let meaningCalls = 0;
    const seenTranslateInputs: string[] = [];

    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ content: string }>; system: unknown };
      const sys = typeof body.system === 'string' ? body.system : JSON.stringify(body.system);
      if (sys.includes('You research one song')) {
        bgCalls++;
        return messageResponse(
          JSON.stringify({
            found: true,
            background: 'Canonical widened backstory.',
            notes: [],
            confidence: 'high',
            sources: ['wikipedia.org'],
            title: '',
          }),
        );
      }
      if (sys.includes('short, insightful song explanations')) {
        meaningCalls++;
        return messageResponse(
          JSON.stringify({
            summary: `Summary #${meaningCalls}`,
            meaning: `Meaning #${meaningCalls}`,
            highlights: [],
          }),
        );
      }
      trCalls++;
      seenTranslateInputs.push(body.messages[0]?.content ?? '');
      return messageResponse(
        JSON.stringify({
          source_language: 'en',
          declined_reason: '',
          translations: [{ i: 0, t: `Tr #${trCalls}` }],
        }),
      );
    });

    const { proxy } = setup(fetchMock);

    // Validators normalize omitted widenWhenMissing to canonical default `true`
    expect(
      validateTranslateRequest({
        trackId: 'widen-1',
        song: { trackId: 'widen-1', title: 'Track W', artist: 'Artist W', album: 'Album W' },
        slots: [{ lineIndex: 0, background: false, text: 'Hello', sectionHeader: false }],
        targetLanguage: 'ko',
        model: CLAUDE_HAIKU,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
        songBackground: true,
      })?.widenWhenMissing,
    ).toBe(true);
    expect(
      validateExplainSongRequest({
        trackId: 'widen-1',
        title: 'Track W',
        artist: 'Artist W',
        album: 'Album W',
        lines: ['Hello'],
        targetLanguage: 'ko',
        model: CLAUDE_HAIKU,
        songBackground: true,
      })?.widenWhenMissing,
    ).toBe(true);

    // translate() with omitted widenWhenMissing must write AND read the SAME background cache key (widen=true)
    const trOmitted = await proxy.translate({
      trackId: 'widen-1',
      song: { trackId: 'widen-1', title: 'Track W', artist: 'Artist W', album: 'Album W' },
      slots: [{ lineIndex: 0, background: false, text: 'Hello', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: false,
      songBackground: true,
    });
    expect(trOmitted.ok).toBe(true);
    expect(bgCalls).toBe(1);
    expect(seenTranslateInputs[0]).toContain('Canonical widened backstory.');

    // translate() with explicit widenWhenMissing: true must hit the exact same translation cache!
    const trExplicit = await proxy.translate({
      trackId: 'widen-1',
      song: { trackId: 'widen-1', title: 'Track W', artist: 'Artist W', album: 'Album W' },
      slots: [{ lineIndex: 0, background: false, text: 'Hello', sectionHeader: false }],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: false,
      songBackground: true,
      widenWhenMissing: true,
    });
    expect(trExplicit.fromCache).toBe(true);
    expect(trCalls).toBe(1);

    // explainSong() with omitted widenWhenMissing vs explicit widenWhenMissing: true must share meaning + background cache!
    const mOmitted = await proxy.explainSong({
      trackId: 'widen-1',
      title: 'Track W',
      artist: 'Artist W',
      album: 'Album W',
      lines: ['Hello'],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
      songBackground: true,
    });
    expect(mOmitted.kind).toBe('ready');
    expect(bgCalls).toBe(1); // reused background cached by translate()
    expect(meaningCalls).toBe(1);

    const mExplicit = await proxy.explainSong({
      trackId: 'widen-1',
      title: 'Track W',
      artist: 'Artist W',
      album: 'Album W',
      lines: ['Hello'],
      targetLanguage: 'ko',
      model: CLAUDE_HAIKU,
      songBackground: true,
      widenWhenMissing: true,
    });
    expect(mExplicit.kind).toBe('ready');
    expect(meaningCalls).toBe(1); // cache hit!

    // Standalone getStoredBackground with album & widenWhenMissing finds the stored entry
    const stored = proxy.getStoredBackground('Track W', 'Artist W', 'ko', CLAUDE_HAIKU, true, 'Album W');
    expect(stored?.background).toBe('Canonical widened backstory.');
  });

  // ---- Single-choice Gemini & Dual-provider isolation tests ----------------
  describe('Gemini single-choice provider, independent queues/cooldowns/rejections, and cache isolation', () => {
    const GEMINI_TEST_KEY = ['AIza', 'SyProxyGeminiTestKey1234567890abcd'].join('');

    function geminiResponse(
      text: string,
      opts: {
        status?: number;
        finishReason?: string;
        modelVersion?: string;
        thoughtText?: string;
        groundingChunks?: Array<{ web: { title: string; uri: string } }>;
        webSearchQueries?: string[];
        promptTokens?: number;
        candidatesTokens?: number;
        thoughtsTokens?: number;
        headers?: Record<string, string>;
      } = {},
    ): Response {
      const parts: Array<Record<string, unknown>> = [];
      if (opts.thoughtText) parts.push({ thought: true, text: opts.thoughtText });
      if (text) parts.push({ text });
      const payload = {
        ...(opts.modelVersion ? { modelVersion: opts.modelVersion } : {}),
        candidates: [
          {
            finishReason: opts.finishReason ?? 'STOP',
            content: { parts },
            ...(opts.groundingChunks || opts.webSearchQueries
              ? {
                  groundingMetadata: {
                    ...(opts.groundingChunks ? { groundingChunks: opts.groundingChunks } : {}),
                    ...(opts.webSearchQueries ? { webSearchQueries: opts.webSearchQueries } : {}),
                  },
                }
              : {}),
          },
        ],
        usageMetadata: {
          promptTokenCount: opts.promptTokens ?? 120,
          candidatesTokenCount: opts.candidatesTokens ?? 60,
          ...(opts.thoughtsTokens ? { thoughtsTokenCount: opts.thoughtsTokens } : {}),
        },
      };
      return new Response(JSON.stringify(payload), { status: opts.status ?? 200, headers: opts.headers });
    }

    it('routes all 6 AI features to Gemini 3.5 Flash-Lite with x-goog-api-key header only, redirect manual, thought filter, and scoped grounding 400 retry', async () => {
      const requests: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];
      let bgAttempts = 0;

      const fetchImpl: FetchLike = async (url, init) => {
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        requests.push({ url, init: init ?? {}, body: parsedBody });

        // Security assertions on every single Gemini HTTP request
        expect(url).toMatch(
          /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-(?:3\.5|2\.5)-flash-lite:generateContent$/,
        );
        expect(url).not.toContain('?key=');
        expect(init?.redirect).toBe('manual');
        const headers = init?.headers as Record<string, string>;
        expect(headers['x-goog-api-key']).toBe(GEMINI_TEST_KEY);

        const sys = (((parsedBody.systemInstruction as { parts: Array<{ text: string }> }).parts[0]!).text);
        if (parsedBody.tools) {
          bgAttempts++;
          // First background attempt returns 400 for google_search + responseSchema -> triggers 1 safe retry without responseSchema
          if (bgAttempts === 1) {
            expect((parsedBody.generationConfig as Record<string, unknown>).responseSchema).toBeDefined();
            return new Response(
              JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'responseSchema not allowed with search' } }),
              { status: 400 },
            );
          }
          expect((parsedBody.generationConfig as Record<string, unknown>).responseSchema).toBeUndefined();
          return geminiResponse(
            '```json\n{"found":true,"background":"Gemini grounded song backstory.","notes":[{"phrase":"抜錨","meaning":"출항"}],"title":"발묘","confidence":"medium","sources":["untrusted-model-source"]}\n```',
            {
              modelVersion: 'gemini-3.5-flash-lite-001',
              groundingChunks: [
                {
                  web: {
                    title: 'namu.wiki',
                    uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/token1',
                  },
                },
                {
                  web: {
                    title: 'VocaDB Page',
                    uri: 'https://vocadb.net/S/12345',
                  },
                },
              ],
              webSearchQueries: ['抜錨 ナナホシ管弦楽団'],
            },
          );
        }

        // Verify additionalProperties is never sent in responseSchema
        expect(JSON.stringify(parsedBody.generationConfig)).not.toContain('additionalProperties');

        if (sys.includes('You identify songs for a lyrics search')) {
          return geminiResponse('{"found":true,"title":"抜錨","artist":"ナナホシ管弦楽団"}', {
            modelVersion: 'gemini-2.5-flash-lite-001',
          });
        }
        if (sys.includes('song explanations')) {
          return geminiResponse(
            '{"summary":"출항을 다짐하는 곡이에요.","meaning":"첫 문단이에요.\\n\\n둘째 문단이에요.","highlights":[{"line":"抜錨を見て","note":"닻을 올리는 장면이에요."}]}',
            { thoughtText: 'thinking internal {not json', modelVersion: 'gemini-3.5-flash-lite-001' },
          );
        }
        if (sys.includes('add furigana')) {
          return geminiResponse(
            '{"source_language":"ja","declined_reason":"","translations":[{"i":0,"t":"{抜錨|ばつびょう}を{見|み}て"}]}',
            { modelVersion: 'gemini-3.5-flash-lite-001' },
          );
        }
        if (sys.includes('how song lyrics sound')) {
          return geminiResponse(
            '{"source_language":"ja","declined_reason":"","translations":[{"i":0,"t":"바츠뵤오 미테"}]}',
            { modelVersion: 'gemini-2.5-flash-lite-001' },
          );
        }
        return geminiResponse(
          '{"source_language":"ja","declined_reason":"","translations":[{"i":0,"t":"닻을 올리는 걸 봐"}]}',
          { thoughtText: 'draft thought text', modelVersion: 'gemini-3.5-flash-lite-001' },
        );
      };

      const { store, proxy, usage, diagnostics } = setup(fetchImpl);
      store.setApiKey(GEMINI_TEST_KEY, 'gemini');
      // Paid tier enables google_search on 3.5 Flash-Lite
      usage.setGeminiFreeTier(false);

      const slot = [{ lineIndex: 0, background: false, text: '抜錨を見て', sectionHeader: false }];

      // 1) Translate (also triggers background with scoped 400 retry + strict grounding domain extraction)
      const tr = await proxy.translate({
        trackId: 'gem-1',
        song: { trackId: 'gem-1', title: '抜錨', artist: 'ナナホシ管弦楽団' },
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
        songBackground: true,
      });
      expect(tr.ok).toBe(true);
      expect(tr.provider).toBe('gemini');
      expect(tr.texts).toEqual(['닻을 올리는 걸 봐']);
      expect(bgAttempts).toBe(2);

      const storedBg = proxy.getStoredBackground('抜錨', 'ナナホシ管弦楽団', 'ko', GEMINI_35_FLASH_LITE, true);
      expect(storedBg?.found).toBe(true);
      // Model-generated "untrusted-model-source" excluded; strictly verified HTTPS hosts kept
      expect(storedBg?.sources).toEqual(['namu.wiki', 'vocadb.net']);

      // 2) Reading
      const rd = await proxy.reading({
        trackId: 'gem-1',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_FLASH_LITE,
        sonnetStandIn: false,
      });
      expect(rd.ok).toBe(true);
      expect(rd.provider).toBe('gemini');
      expect(rd.texts).toEqual(['바츠뵤오 미테']);

      // 3) Furigana
      const furi = await proxy.furigana({
        trackId: 'gem-1',
        slots: slot,
        script: 'hiragana',
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        sonnetStandIn: false,
      });
      expect(furi.ok).toBe(true);
      expect(furi.provider).toBe('gemini');
      expect(furi.texts).toEqual(['{抜錨|ばつびょう}を{見|み}て']);

      // 4) Explain song (reuses cached Gemini background)
      const meaning = await proxy.explainSong({
        trackId: 'gem-1',
        title: '抜錨',
        artist: 'ナナホシ管弦楽団',
        lines: ['抜錨を見て'],
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        songBackground: true,
      });
      expect(meaning.kind).toBe('ready');
      if (meaning.kind === 'ready') {
        expect(meaning.provider).toBe('gemini');
        expect(meaning.meaning.summary).toBe('출항을 다짐하는 곡이에요.');
        expect(meaning.background?.sources).toEqual(['namu.wiki', 'vocadb.net']);
      }

      // 5) OriginalNames Tier 3 nativeName
      const native = await proxy.nativeName({
        title: '발묘',
        artist: '나나호시 관현악단',
        provider: 'gemini',
        model: GEMINI_FLASH_LITE,
      });
      expect(native).toEqual({ kind: 'found', title: '抜錨', artist: 'ナナホシ管弦楽団' });

      // Usage recorded as paid Gemini + modelVersion recorded in diagnostics
      const snap = usage.snapshot();
      expect(snap.geminiFreeTier).toBe(false);
      expect(snap.geminiPaidUsd).toBeGreaterThan(0);
      expect(snap.geminiRequestsToday).toBe(6);
      expect(snap.estimatedUsd).toBe(0);
      expect(diagnostics.list().some((d) => d.modelVersion === 'gemini-3.5-flash-lite-001')).toBe(true);
    });

    it('preserves existing Claude cache 100% and isolates Gemini cache under gemini prefix without cross-fallback', async () => {
      let claudeHits = 0;
      let geminiHits = 0;
      const fetchImpl: FetchLike = async (url) => {
        if (url.includes('anthropic.com')) {
          claudeHits++;
          return messageResponse(
            '{"source_language":"en","declined_reason":"","translations":[{"i":0,"t":"클로드 번역"}]}',
          );
        }
        geminiHits++;
        return geminiResponse(
          '{"source_language":"en","declined_reason":"","translations":[{"i":0,"t":"제미나이 번역"}]}',
        );
      };

      const { store, proxy } = setup(fetchImpl);
      store.setApiKey(GEMINI_TEST_KEY, 'gemini');

      const slot = [{ lineIndex: 0, background: false, text: 'Hello world', sectionHeader: false }];

      // 1. Claude populates its legacy cache key
      const c1 = await proxy.translate({
        trackId: 'cache-iso-1',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'claude',
        model: CLAUDE_HAIKU,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });
      expect(c1.texts).toEqual(['클로드 번역']);
      expect(c1.fromCache).toBe(false);
      expect(claudeHits).toBe(1);

      // 2. Switching to Gemini does NOT read Claude cache and writes its own isolated Gemini cache
      const g1 = await proxy.translate({
        trackId: 'cache-iso-1',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });
      expect(g1.texts).toEqual(['제미나이 번역']);
      expect(g1.fromCache).toBe(false);
      expect(g1.provider).toBe('gemini');
      expect(geminiHits).toBe(1);

      // 3. Switching back to Claude hits the untouched Claude cache (zero network calls!)
      const c2 = await proxy.translate({
        trackId: 'cache-iso-1',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'claude',
        model: CLAUDE_HAIKU,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });
      expect(c2.texts).toEqual(['클로드 번역']);
      expect(c2.fromCache).toBe(true);
      expect(claudeHits).toBe(1);

      // 4. Calling Gemini again hits the Gemini cache
      const g2 = await proxy.translate({
        trackId: 'cache-iso-1',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });
      expect(g2.texts).toEqual(['제미나이 번역']);
      expect(g2.fromCache).toBe(true);
      expect(geminiHits).toBe(1);
    });

    it('keeps outbound queues, 429 cooldowns, 401/403 key rejections, and RECITATION refusals strictly independent', async () => {
      let nowMs = 1_000_000;
      let releaseClaude!: () => void;
      const claudeBlocker = new Promise<void>((resolve) => {
        releaseClaude = resolve;
      });
      const events: string[] = [];

      const fetchImpl: FetchLike = async (url) => {
        if (url.includes('anthropic.com')) {
          events.push('claude:start');
          await claudeBlocker;
          events.push('claude:end');
          return messageResponse(
            '{"source_language":"en","declined_reason":"","translations":[{"i":0,"t":"클로드 완료"}]}',
          );
        }
        events.push('gemini:call');
        return geminiResponse(
          '{"source_language":"en","declined_reason":"","translations":[{"i":0,"t":"제미나이 완료"}]}',
        );
      };

      const { store, proxy } = setup(fetchImpl, { now: () => nowMs });
      store.setApiKey(GEMINI_TEST_KEY, 'gemini');
      const slot = [{ lineIndex: 0, background: false, text: 'Independent queue line', sectionHeader: false }];

      // Independent serial queues: Gemini finishes while Claude request is still in-flight!
      const claudePromise = proxy.translate({
        trackId: 'queue-c',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'claude',
        model: CLAUDE_HAIKU,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });
      const geminiResult = await proxy.translate({
        trackId: 'queue-g',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });
      expect(geminiResult.ok).toBe(true);
      expect(events).toContain('gemini:call');
      expect(events).not.toContain('claude:end');

      releaseClaude();
      const claudeResult = await claudePromise;
      expect(claudeResult.ok).toBe(true);

      // Independent 429 cooldown & 403 rejection & 3xx redirect blocking & RECITATION refusal (NO cross-fallback to Claude!)
      let mode: '429' | '403' | '302' | 'recitation' = '429';
      let claudeCallsInFailurePhase = 0;
      const failFetch: FetchLike = async (url) => {
        if (url.includes('anthropic.com')) {
          claudeCallsInFailurePhase++;
          return messageResponse(
            '{"source_language":"en","declined_reason":"","translations":[{"i":0,"t":"클로드 정상"}]}',
          );
        }
        if (mode === '429') {
          return new Response(
            JSON.stringify({
              error: { status: 'RESOURCE_EXHAUSTED', details: [{ retryDelay: '20s' }] },
            }),
            { status: 429 },
          );
        }
        if (mode === '403') {
          return new Response(
            JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: 'API key invalid' } }),
            { status: 403 },
          );
        }
        if (mode === '302') {
          return new Response('', { status: 302, headers: { Location: 'https://evil.example.com' } });
        }
        return geminiResponse('', { finishReason: 'RECITATION' });
      };

      const s2 = setup(failFetch, { now: () => nowMs });
      s2.store.setApiKey(GEMINI_TEST_KEY, 'gemini');

      // 429 puts ONLY Gemini on 20s cooldown; Claude still succeeds immediately!
      const r429 = await s2.proxy.translate({
        trackId: 'iso-429',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });
      expect(r429.ok).toBe(false);
      expect(r429.failure).toBe('RATE_LIMIT');
      expect(s2.proxy.getCooldownUntilMs('gemini')).toBe(nowMs + 20_000);
      expect(s2.proxy.getCooldownUntilMs('claude')).toBe(0);
      expect(claudeCallsInFailurePhase).toBe(0); // NO auto cross-fallback!

      // Claude works during Gemini cooldown
      const cDuringGeminiCooldown = await s2.proxy.translate({
        trackId: 'iso-c-ok',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'claude',
        model: CLAUDE_HAIKU,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });
      expect(cDuringGeminiCooldown.ok).toBe(true);
      expect(claudeCallsInFailurePhase).toBe(1);

      // Advance clock past Gemini cooldown -> test RECITATION maps to REFUSAL
      nowMs += 25_000;
      mode = 'recitation';
      const rRefusal = await s2.proxy.translate({
        trackId: 'iso-recit',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });
      expect(rRefusal.ok).toBe(false);
      expect(rRefusal.failure).toBe('REFUSAL');

      // 302 redirect is blocked as NETWORK
      mode = '302';
      const r302 = await s2.proxy.translate({
        trackId: 'iso-302',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });
      expect(r302.ok).toBe(false);
      expect(r302.failure).toBe('NETWORK');

      // 403 rejects ONLY Gemini key; Claude remains usable
      mode = '403';
      const r403 = await s2.proxy.translate({
        trackId: 'iso-403',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });
      expect(r403.ok).toBe(false);
      expect(r403.failure).toBe('KEY_REJECTED');
      expect(s2.store.isKeyRejected('gemini')).toBe(true);
      expect(s2.store.isKeyRejected('claude')).toBe(false);
      expect(s2.store.isKeyUsable('claude')).toBe(true);

      // Diagnostics strictly allowlisted: Gemini model, RECITATION/RESOURCE_EXHAUSTED/PERMISSION_DENIED/redirect_blocked preserved; no raw key
      const diagEntries = s2.diagnostics.list();
      expect(diagEntries.some((d) => d.model === GEMINI_35_FLASH_LITE && d.detail === 'PERMISSION_DENIED')).toBe(true);
      expect(diagEntries.some((d) => d.model === GEMINI_35_FLASH_LITE && d.detail === 'redirect_blocked')).toBe(true);
      expect(diagEntries.some((d) => d.model === GEMINI_35_FLASH_LITE && d.detail === 'RECITATION')).toBe(true);
      expect(diagEntries.some((d) => d.model === GEMINI_35_FLASH_LITE && d.detail === 'RESOURCE_EXHAUSTED')).toBe(true);
      expect(JSON.stringify(diagEntries)).not.toContain(GEMINI_TEST_KEY);
    });

    it('skips new google_search on free Gemini 3.5 Flash-Lite while still serving cached backgrounds and continuing translation (P1-02)', async () => {
      const fetchCalls: Array<{ tools: unknown; model: string }> = [];
      const fetchImpl: FetchLike = async (url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        fetchCalls.push({ tools: body.tools, model: url });
        if (body.tools) {
          return geminiResponse(
            '{"found":true,"background":"Saved paid background.","notes":[],"title":"","confidence":"high","sources":[]}',
            { groundingChunks: [{ web: { title: 'namu.wiki', uri: 'https://namu.wiki/w/Test' } }] },
          );
        }
        return geminiResponse('{"source_language":"ja","declined_reason":"","translations":[{"i":0,"t":"번역 완료"}]}');
      };

      const { store, proxy, usage } = setup(fetchImpl);
      store.setApiKey(GEMINI_TEST_KEY, 'gemini');
      // Free tier ON (default)
      expect(usage.isGeminiFreeTier()).toBe(true);

      const slot = [{ lineIndex: 0, background: false, text: '抜錨を見て', sectionHeader: false }];
      const trFree = await proxy.translate({
        trackId: 'free-35-bg',
        song: { trackId: 'free-35-bg', title: 'New Song', artist: 'Artist' },
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
        songBackground: true,
      });
      // Translation succeeded, and NO google_search request was sent!
      expect(trFree.ok).toBe(true);
      expect(trFree.texts).toEqual(['번역 완료']);
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]?.tools).toBeUndefined();

      // Pre-populate background on paid mode, then switch back to free mode -> cached background is STILL served!
      usage.setGeminiFreeTier(false);
      const paidBg = await proxy.ensureBackground({
        title: 'Cached Song',
        artist: 'Artist',
        targetLanguage: 'ko',
        lyrics: ['抜錨を見て'],
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
      });
      expect(paidBg?.background).toBe('Saved paid background.');

      usage.setGeminiFreeTier(true);
      const countBefore = fetchCalls.length;
      const freeCachedBg = await proxy.ensureBackground({
        title: 'Cached Song',
        artist: 'Artist',
        targetLanguage: 'ko',
        lyrics: ['抜錨を見て'],
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
      });
      expect(freeCachedBg?.background).toBe('Saved paid background.');
      expect(fetchCalls.length).toBe(countBefore); // Zero new search requests!
    });

    describe('Gemini 4 models', () => {
      const slot = [{ lineIndex: 0, background: false, text: '抜錨を見て', sectionHeader: false }];
      const translateReq = (model: typeof GEMINI_HELIUM | typeof GEMINI_4_NEON | typeof GEMINI_35_FLASH_LITE) => ({
        trackId: 'gemini4',
        song: { trackId: 'gemini4', title: 'New Song', artist: 'Artist' },
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini' as const,
        model,
        speech: 'auto' as const,
        mode: 'natural' as const,
        sonnetStandIn: false,
        songBackground: true,
      });

      function setupGemini4() {
        const requests: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];
        const ctx = setup(async (url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          requests.push({ url, init: init ?? {}, body });
          if (body.tools) {
            return geminiResponse(
              '{"found":true,"background":"Backstory.","notes":[],"title":"","confidence":"high","sources":[]}',
              { groundingChunks: [{ web: { title: 'namu.wiki', uri: 'https://namu.wiki/w/Test' } }], webSearchQueries: ['a', 'b'] },
            );
          }
          const model = /models\/([^:]+):/.exec(url)![1]!;
          return geminiResponse(
            JSON.stringify({ source_language: 'ja', declined_reason: '', translations: [{ i: 0, t: `번역 ${model}` }] }),
            { modelVersion: model, promptTokens: 1_000_000, candidatesTokens: 0 },
          );
        });
        ctx.store.setApiKey(GEMINI_TEST_KEY, 'gemini');
        return { ...ctx, requests };
      }

      it('sends Helium on the free tier without google_search, and with it on the paid tier', async () => {
        const free = setupGemini4();
        const freeResult = await free.proxy.translate(translateReq(GEMINI_HELIUM));
        expect(freeResult.texts).toEqual(['번역 gemini-helium']);
        expect(free.requests).toHaveLength(1);
        expect(free.requests[0]!.body.tools).toBeUndefined();
        expect(free.usage.snapshot().geminiPaidUsd).toBe(0);

        const paid = setupGemini4();
        paid.usage.setGeminiFreeTier(false);
        expect((await paid.proxy.translate(translateReq(GEMINI_HELIUM))).ok).toBe(true);
        expect(paid.requests).toHaveLength(2);
        expect(paid.requests[0]!.body.tools).toEqual([{ google_search: {} }]);
        // 1,000,120 input ($1.50/M) + 60 output ($7.50/M) + 2 queries ($14/1,000)
        expect(paid.usage.snapshot().geminiPaidUsd).toBeCloseTo(1.50018 + 0.00045 + 0.028, 6);
      });

      it('sends paid Neon with header-only key, no redirects, LOW thinking, and no temperature', async () => {
        const { proxy, usage, requests, diagnostics } = setupGemini4();
        usage.setGeminiFreeTier(false);
        usage.setMonthlyLimitUsd(0); // The mock's large token counts would hit the default cap.
        expect((await proxy.translate(translateReq(GEMINI_4_NEON))).ok).toBe(true);
        await proxy.reading({
          trackId: 'gemini4',
          slots: slot,
          targetLanguage: 'ko',
          provider: 'gemini',
          model: GEMINI_4_NEON,
          sonnetStandIn: false,
        });
        await proxy.nativeName({ title: '발묘', artist: 'A', provider: 'gemini', model: GEMINI_4_NEON });
        expect(requests).toHaveLength(4);
        for (const { url, init, body } of requests) {
          expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent');
          expect(init.redirect).toBe('manual');
          expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe(GEMINI_TEST_KEY);
          expect(String(init.body)).not.toContain(GEMINI_TEST_KEY);
          const config = body.generationConfig as Record<string, unknown>;
          expect(config.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
          expect(config).not.toHaveProperty('temperature');
        }
        const entries = diagnostics.list();
        expect(entries.every((entry) => entry.model === GEMINI_4_NEON)).toBe(true);
        expect(JSON.stringify(entries)).not.toContain(GEMINI_TEST_KEY);
      });

      it('blocks every Neon request on the free tier before the network and logs why', async () => {
        const { proxy, usage, requests, diagnostics, store } = setupGemini4();
        expect(usage.isGeminiFreeTier()).toBe(true);
        expect(await proxy.translate(translateReq(GEMINI_4_NEON))).toMatchObject({ ok: false, failure: 'BAD_REQUEST' });
        expect(
          await proxy.explainSong({
            trackId: 'gemini4',
            title: 'New Song',
            artist: 'Artist',
            lines: ['抜錨を見て'],
            targetLanguage: 'ko',
            provider: 'gemini',
            model: GEMINI_4_NEON,
          }),
        ).toEqual({ kind: 'unavailable', failure: 'BAD_REQUEST' });
        expect(
          await proxy.nativeName({ title: '발묘', artist: 'A', provider: 'gemini', model: GEMINI_4_NEON }),
        ).toEqual({ kind: 'unavailable', retryLater: false });

        expect(requests).toHaveLength(0);
        expect(usage.snapshot().geminiRequestsToday).toBe(0);
        expect(store.isKeyUsable('gemini')).toBe(true);
        expect(diagnostics.list()[0]).toMatchObject({
          model: GEMINI_4_NEON,
          failure: 'BAD_REQUEST',
          detail: 'not sent: paid_tier_required',
        });
      });

      it('blocks a Neon request queued as paid when the free tier is turned on before it is sent', async () => {
        const { proxy, usage, requests } = setupGemini4();
        usage.setGeminiFreeTier(false);
        const pending = proxy.translate({ ...translateReq(GEMINI_4_NEON), songBackground: false });
        usage.setGeminiFreeTier(true);
        expect(await pending).toMatchObject({ ok: false, failure: 'BAD_REQUEST' });
        expect(requests).toHaveLength(0);
      });

      it('keeps translation caches separate per Gemini model', async () => {
        const { proxy, usage, requests } = setupGemini4();
        usage.setGeminiFreeTier(false);
        const models = [GEMINI_35_FLASH_LITE, GEMINI_HELIUM, GEMINI_4_NEON] as const;
        for (const fromCache of [false, true]) {
          for (const model of models) {
            const result = await proxy.translate({ ...translateReq(model), songBackground: false });
            expect(result).toMatchObject({ ok: true, fromCache, texts: [`번역 ${model}`] });
          }
        }
        expect(requests).toHaveLength(3);
      });

      it('validates Gemini 4 configs and falls back to the default model for free-tier Neon', () => {
        const config = { enabled: true, provider: 'gemini', freeTier: true, settingsGeneration: 1 };
        expect(validateActiveConfig({ ...config, model: GEMINI_HELIUM })?.model).toBe(GEMINI_HELIUM);
        expect(validateActiveConfig({ ...config, model: GEMINI_4_NEON })?.model).toBe(GEMINI_35_FLASH_LITE);
        expect(validateActiveConfig({ ...config, model: GEMINI_4_NEON, freeTier: false })?.model).toBe(GEMINI_4_NEON);
        expect(validateActiveConfig({ ...config, model: 'gemini-4-carbon' })).toBeNull();
        expect(validateActiveConfig({ ...config, provider: 'claude', model: GEMINI_HELIUM })).toBeNull();
        expect(validateTranslateRequest(translateReq(GEMINI_4_NEON))?.model).toBe(GEMINI_4_NEON);
        expect(validateTranslateRequest({ ...translateReq(GEMINI_HELIUM), model: 'gemini-helium/../x' })).toBeNull();
      });
    });

    it('preserves historical gemini-2.5-flash diagnostic records when loading from disk (P1-02)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'griffin-diag-legacy-'));
      dirs.push(dir);
      const diagPath = join(dir, 'diag.json');
      writeFileSync(
        diagPath,
        JSON.stringify([
          {
            at: 1_700_000_000_000,
            purpose: 'translate',
            model: GEMINI_LEGACY_25_FLASH,
            failure: null,
            httpCode: 200,
            stopReason: 'STOP',
            elapsedMs: 320,
            linesAsked: 10,
            linesGot: 10,
            inputTokens: 500,
            outputTokens: 250,
            searches: null,
            cacheRead: 0,
            cacheWrite: null,
            detail: null,
          },
        ]),
      );
      const log = new ClaudeDiagnosticsLog(diagPath);
      const entries = log.list();
      expect(entries).toHaveLength(1);
      expect(entries[0]?.model).toBe(GEMINI_LEGACY_25_FLASH);
    });

    it('aborts late provider sends after active config switches during background lookup, queue wait, or 400 retry while keeping original usage ledger (P1-04, P1-07)', async () => {
      let releaseBg!: () => void;
      const bgBlocker = new Promise<void>((resolve) => {
        releaseBg = resolve;
      });
      const sentEndpoints: string[] = [];

      const fetchImpl: FetchLike = async (url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sentEndpoints.push(body.tools ? `gemini:bg` : url.includes('anthropic.com') ? 'claude' : 'gemini:main');
        if (body.tools) {
          await bgBlocker;
          return geminiResponse(
            '{"found":true,"background":"Slow bg.","notes":[],"title":"","confidence":"high","sources":[]}',
            { promptTokens: 1000, candidatesTokens: 500 },
          );
        }
        return geminiResponse('{"source_language":"en","declined_reason":"","translations":[{"i":0,"t":"늦은 번역"}]}');
      };

      const { store, proxy, usage } = setup(fetchImpl);
      store.setApiKey(GEMINI_TEST_KEY, 'gemini');
      proxy.setActiveConfig({
        enabled: true,
        provider: 'gemini',
        model: GEMINI_FLASH_LITE,
        freeTier: true,
        settingsGeneration: 1,
      });

      const slot = [{ lineIndex: 0, background: false, text: 'Hello switch', sectionHeader: false }];
      const pendingTranslate = proxy.translate({
        trackId: 'switch-1',
        song: { trackId: 'switch-1', title: 'Switch Song', artist: 'Artist' },
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_FLASH_LITE,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
        songBackground: true,
        settingsGeneration: 1,
      });

      // Wait until background fetch is in-flight, then switch active provider to Claude AND flip Gemini to paid!
      await vi.waitFor(() => expect(sentEndpoints).toEqual(['gemini:bg']));
      proxy.setActiveConfig({
        enabled: true,
        provider: 'claude',
        model: CLAUDE_HAIKU,
        freeTier: false,
        settingsGeneration: 2,
      });
      releaseBg();

      const res = await pendingTranslate;
      expect(res.ok).toBe(false);
      // Main Gemini translate request was NEVER sent after switching to Claude!
      expect(sentEndpoints).toEqual(['gemini:bg']);
      // Already-sent background request's usage was recorded to its original FREE snapshot (paid USD stays $0)!
      expect(usage.snapshot().geminiRequestsToday).toBe(1);
      expect(usage.snapshot().geminiPaidUsd).toBe(0);
    });

    it('sanitizes disk-cached Gemini background sources and lyric quotes on read (P1-08)', async () => {
      const longLyric = '金輪際現れない一番星の生まれ変わり';
      const lyrics = ['完璧で究極のアイドル', longLyric];
      // Populate via paid Gemini response with no valid grounding chunks (model tries to smuggle sources & lyric quotes)
      const fetchWithPoison: FetchLike = async () =>
        geminiResponse(
          JSON.stringify({
            found: true,
            background: `오프닝 곡이에요. 가사에 ${longLyric}라고 나와요.`,
            notes: [{ phrase: '推し', meaning: '최애' }],
            title: longLyric,
            confidence: 'medium',
            sources: ['Arbitrary Lyric Sentence', 'namu.wiki'],
          }),
          {
            groundingChunks: [
              {
                web: {
                  title: 'Random Unverified Page Title',
                  uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/x',
                },
              },
            ],
          },
        );

      const s = setup(fetchWithPoison);
      s.store.setApiKey(GEMINI_TEST_KEY, 'gemini');
      s.usage.setGeminiFreeTier(false);
      const bg = await s.proxy.ensureBackground({
        title: 'Idol',
        artist: 'YOASOBI',
        targetLanguage: 'ko',
        lyrics,
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
      });
      expect(bg).not.toBeNull();
      // Model-generated sources & unverified redirect title excluded -> []
      expect(bg?.sources).toEqual([]);
      // Quoted >=12-char lyric sentence & quoted title stripped
      expect(bg?.background).not.toContain('金輪際');
      expect(bg?.background).toContain('오프닝 곡이에요.');
      expect(bg?.title).toBe('');

      // Simulate an older/poisoned disk cache entry containing untrusted sources & lyric quote
      const memMap = (
        s.cache as unknown as {
          memBackgrounds: Map<string, { background: string; sources: string[]; title: string }>;
        }
      ).memBackgrounds;
      for (const entry of memMap.values()) {
        entry.sources = ['not a host!', 'http://bad.com', 'wikipedia.org'];
        entry.background = `안전한 문장이에요. ${longLyric} 인용 문장이에요.`;
        entry.title = longLyric;
      }
      const readBack = s.proxy.getStoredBackground(
        'Idol',
        'YOASOBI',
        'ko',
        GEMINI_35_FLASH_LITE,
        true,
        null,
        'gemini',
        lyrics,
      );
      expect(readBack?.sources).toEqual(['wikipedia.org']);
      expect(readBack?.background).not.toContain('金輪際');
      expect(readBack?.background).toContain('안전한 문장이에요.');
      expect(readBack?.title).toBe('');
    });

    it('restricts 400 retry to search+schema conflict, shares a single AbortSignal, and enforces absolute deadline (P2-03)', async () => {
      // 1) Unrelated 400 must NOT retry
      let unrelatedCalls = 0;
      const sUnrelated = setup(async () => {
        unrelatedCalls++;
        return new Response(
          JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'Invalid temperature parameter' } }),
          { status: 400 },
        );
      });
      sUnrelated.store.setApiKey(GEMINI_TEST_KEY, 'gemini');
      sUnrelated.usage.setGeminiFreeTier(false);
      const bgFail = await sUnrelated.proxy.ensureBackground({
        title: 'BadParam',
        artist: 'Artist',
        targetLanguage: 'ko',
        lyrics: ['line'],
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
      });
      expect(bgFail).toBeNull();
      expect(unrelatedCalls).toBe(1);

      // 2) Search+schema conflict retries ONCE sharing the exact same AbortSignal
      const seenSignals: Array<AbortSignal | null | undefined> = [];
      let conflictCalls = 0;
      const sShared = setup(async (_url, init) => {
        conflictCalls++;
        seenSignals.push(init?.signal);
        if (conflictCalls === 1) {
          return new Response(
            JSON.stringify({
              error: { status: 'INVALID_ARGUMENT', message: 'responseSchema is not supported with google_search tool' },
            }),
            { status: 400 },
          );
        }
        return geminiResponse(
          '{"found":true,"background":"Retried ok.","notes":[],"title":"","confidence":"high","sources":[]}',
        );
      });
      sShared.store.setApiKey(GEMINI_TEST_KEY, 'gemini');
      sShared.usage.setGeminiFreeTier(false);
      const bgOk = await sShared.proxy.ensureBackground({
        title: 'SharedSignal',
        artist: 'Artist',
        targetLanguage: 'ko',
        lyrics: ['line'],
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
      });
      expect(bgOk?.background).toBe('Retried ok.');
      expect(conflictCalls).toBe(2);
      expect(seenSignals[0]).toBeDefined();
      expect(seenSignals[0]).toBe(seenSignals[1]);

      // 3) Expired absolute deadline before retry blocks second attempt and records TIMEOUT
      let clockMs = 1_000;
      let deadlineCalls = 0;
      const sDeadline = setup(
        async () => {
          deadlineCalls++;
          // Simulate first attempt consuming the entire timeout budget
          clockMs += 95_000;
          return new Response(
            JSON.stringify({
              error: { status: 'INVALID_ARGUMENT', message: 'responseSchema not supported with search' },
            }),
            { status: 400 },
          );
        },
        { now: () => clockMs, timeoutMs: 90_000 },
      );
      sDeadline.store.setApiKey(GEMINI_TEST_KEY, 'gemini');
      sDeadline.usage.setGeminiFreeTier(false);
      const bgTimeout = await sDeadline.proxy.ensureBackground({
        title: 'DeadlineSong',
        artist: 'Artist',
        targetLanguage: 'ko',
        lyrics: ['line'],
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
      });
      expect(bgTimeout).toBeNull();
      expect(deadlineCalls).toBe(1);
      expect(sDeadline.diagnostics.list()[0]?.failure).toBe('TIMEOUT');
    });

    it('ignores late 401 after key re-save/clearKeyRejection and clears modelGone only for the healthy model (P2-04)', async () => {
      let releaseLate401!: () => void;
      const lateBlocker = new Promise<void>((r) => {
        releaseLate401 = r;
      });
      let phase: 'late401' | '404' | '200' = 'late401';

      const fetchImpl: FetchLike = async () => {
        if (phase === 'late401') {
          await lateBlocker;
          return new Response(JSON.stringify({ error: { status: 'UNAUTHENTICATED' } }), { status: 401 });
        }
        if (phase === '404') {
          return new Response(JSON.stringify({ error: { status: 'NOT_FOUND', message: 'Model not found' } }), {
            status: 404,
          });
        }
        return geminiResponse('{"source_language":"en","declined_reason":"","translations":[{"i":0,"t":"성공"}]}');
      };

      const { store, proxy } = setup(fetchImpl);
      store.setApiKey(GEMINI_TEST_KEY, 'gemini');
      const slot = [{ lineIndex: 0, background: false, text: 'Gen test', sectionHeader: false }];

      const lateReq = proxy.translate({
        trackId: 'gen-401',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });

      // User clears rejection / re-saves key while previous request is in-flight
      await Promise.resolve();
      store.clearKeyRejection('gemini');
      releaseLate401();
      await lateReq;
      // Late 401 from older key generation MUST NOT mark current key rejected!
      expect(store.isKeyRejected('gemini')).toBe(false);

      // 404 marks ONLY gemini-3.5-flash-lite gone; gemini-2.5-flash-lite stays clean
      phase = '404';
      const goneRes = await proxy.translate({
        trackId: 'gone-35',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });
      expect(goneRes.failure).toBe('MODEL_GONE');
      expect(store.getStatus('gemini', GEMINI_35_FLASH_LITE).modelGone).toBe(true);
      expect(store.getStatus('gemini', GEMINI_FLASH_LITE).modelGone).toBe(false);

      // Healthy 2xx on gemini-2.5-flash-lite does NOT clear 3.5; healthy 2xx on 3.5 DOES clear 3.5
      phase = '200';
      await proxy.translate({
        trackId: 'ok-25',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_FLASH_LITE,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });
      expect(store.getStatus('gemini', GEMINI_35_FLASH_LITE).modelGone).toBe(true);

      await proxy.translate({
        trackId: 'ok-35',
        slots: slot,
        targetLanguage: 'ko',
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        speech: 'auto',
        mode: 'natural',
        sonnetStandIn: false,
      });
      expect(store.getStatus('gemini', GEMINI_35_FLASH_LITE).modelGone).toBe(false);
    });
  });
});
