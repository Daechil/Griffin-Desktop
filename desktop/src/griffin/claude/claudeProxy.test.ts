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
  validateExplainSongRequest,
  validateFuriganaRequest,
  validateTranslateRequest,
  type FetchLike,
} from './claudeProxy';
import { ClaudeKeyStore, type SafeStorageLike } from './claudeStore';
import { CLAUDE_HAIKU, CLAUDE_SONNET, ClaudeUsageTracker } from './claudeUsage';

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

  function setup(fetchImpl: FetchLike, opts: { now?: () => number; initialEnabled?: boolean } = {}) {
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
});
