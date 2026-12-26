import { describe, expect, it } from 'vitest';
import {
  PURPOSE_BACKGROUND,
  PURPOSE_FURIGANA,
  PURPOSE_MEANING,
  PURPOSE_ORIGINAL_NAME,
  PURPOSE_READING,
  PURPOSE_TRANSLATE,
} from './claudeDiagnostics';
import {
  ALLOWED_GEMINI_MODELS,
  GEMINI_35_FLASH_LITE,
  GEMINI_4_NEON,
  GEMINI_FLASH_LITE,
  GEMINI_HELIUM,
  GEMINI_LEGACY_25_FLASH,
  buildGeminiEndpoint,
  buildGeminiRequestBody,
  extractGeminiResponseMeta,
  extractGeminiText,
  extractSafeGeminiErrorCode,
  geminiGroundingAvailable,
  isAllowedGeminiModel,
  isGeminiSearchSchemaConflict,
  parseGeminiRetryDelayMs,
  parseGroundingDomains,
  sanitizeGeminiModel,
  stripCodeFences,
  thinkingBudgetFor,
  thinkingLevelFor,
  toGeminiResponseSchema,
  type GeminiModelId,
} from './geminiAdapter';

describe('geminiAdapter request & response contracts', () => {
  it('enforces HTTPS-only fixed origin, strict model allowlist (3.5 Flash-Lite default), and zero ?key= query string (P1-02)', () => {
    expect(Array.from(ALLOWED_GEMINI_MODELS)).toEqual([
      GEMINI_35_FLASH_LITE,
      GEMINI_FLASH_LITE,
      GEMINI_HELIUM,
      GEMINI_4_NEON,
    ]);
    expect(isAllowedGeminiModel(GEMINI_35_FLASH_LITE)).toBe(true);
    expect(isAllowedGeminiModel(GEMINI_FLASH_LITE)).toBe(true);
    // Deprecated gemini-2.5-flash is rejected on active endpoint allowlist and migrated by sanitizeGeminiModel
    expect(isAllowedGeminiModel(GEMINI_LEGACY_25_FLASH)).toBe(false);
    expect(sanitizeGeminiModel(GEMINI_LEGACY_25_FLASH)).toBe(GEMINI_35_FLASH_LITE);
    expect(sanitizeGeminiModel(GEMINI_FLASH_LITE)).toBe(GEMINI_FLASH_LITE);
    expect(isAllowedGeminiModel('gemini-flash-latest')).toBe(false);
    expect(isAllowedGeminiModel('gemini-3.5-flash-lite/../evil')).toBe(false);
    expect(isAllowedGeminiModel('claude-haiku-5-5')).toBe(false);

    const flash35Url = buildGeminiEndpoint(GEMINI_35_FLASH_LITE);
    expect(flash35Url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
    );
    expect(flash35Url.startsWith('https://')).toBe(true);
    expect(flash35Url).not.toContain('?key=');
    expect(flash35Url).not.toContain('key=');

    const liteUrl = buildGeminiEndpoint(GEMINI_FLASH_LITE);
    expect(liteUrl).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent',
    );

    expect(() => buildGeminiEndpoint(GEMINI_LEGACY_25_FLASH)).toThrow();
    expect(() => buildGeminiEndpoint('gemini-1.5-pro')).toThrow();
    expect(() => buildGeminiEndpoint('../v1/other')).toThrow();
  });

  it('recursively removes additionalProperties from nested objects and arrays without mutating source schema', () => {
    const sourceSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['translations', 'meta'],
      properties: {
        translations: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              i: { type: 'integer' },
              t: { type: 'string' },
            },
            required: ['i', 't'],
          },
        },
        meta: {
          type: 'object',
          additionalProperties: false,
          properties: {
            tags: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: { k: { type: 'string' } },
              },
            },
          },
        },
      },
    };

    const converted = toGeminiResponseSchema(sourceSchema);
    const serialized = JSON.stringify(converted);
    expect(serialized).not.toContain('additionalProperties');
    expect(JSON.stringify(sourceSchema)).toContain('additionalProperties');
    expect((converted.properties as Record<string, unknown>).translations).toBeDefined();
  });

  it('uses thinkingLevel (MINIMAL/LOW) for Gemini 3.5 and keeps thinkingBudget for 2.5 Flash-Lite (P1-02)', () => {
    const schema = {
      type: 'object',
      properties: { found: { type: 'boolean' } },
      required: ['found'],
      additionalProperties: false,
    };

    // Gemini 3.5 Flash-Lite uses thinkingLevel: LOW for translate & MINIMAL for reading/originalName
    expect(thinkingLevelFor(PURPOSE_TRANSLATE)).toBe('LOW');
    expect(thinkingLevelFor(PURPOSE_READING)).toBe('MINIMAL');
    expect(thinkingLevelFor(PURPOSE_ORIGINAL_NAME)).toBe('MINIMAL');

    const translateBody35 = buildGeminiRequestBody({
      purpose: PURPOSE_TRANSLATE,
      model: GEMINI_35_FLASH_LITE,
      system: 'Translate lyrics',
      input: '{"lines":[]}',
      schema,
      maxOutputTokens: 16_000,
    });
    expect(translateBody35.tools).toBeUndefined();
    const genCfg35 = translateBody35.generationConfig as Record<string, unknown>;
    expect(genCfg35.responseMimeType).toBe('application/json');
    expect(JSON.stringify(genCfg35.responseSchema)).not.toContain('additionalProperties');
    expect(genCfg35.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
    expect(genCfg35.maxOutputTokens).toBe(17_024);

    const readingBody35 = buildGeminiRequestBody({
      purpose: PURPOSE_READING,
      model: GEMINI_35_FLASH_LITE,
      system: 'Reading',
      input: '{}',
      schema,
      maxOutputTokens: 8_000,
    });
    expect((readingBody35.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
      thinkingLevel: 'MINIMAL',
    });
    expect((readingBody35.generationConfig as Record<string, unknown>).maxOutputTokens).toBe(8_000);

    const safety = translateBody35.safetySettings as Array<{ category: string; threshold: string }>;
    expect(safety).toHaveLength(4);
    expect(safety.map((s) => s.category)).toEqual([
      'HARM_CATEGORY_HARASSMENT',
      'HARM_CATEGORY_HATE_SPEECH',
      'HARM_CATEGORY_SEXUALLY_EXPLICIT',
      'HARM_CATEGORY_DANGEROUS_CONTENT',
    ]);
    expect(safety.every((s) => s.threshold === 'BLOCK_NONE')).toBe(true);

    // Legacy 2.5 Flash-Lite keeps thinkingBudget
    const meaningBody25 = buildGeminiRequestBody({
      purpose: PURPOSE_MEANING,
      model: GEMINI_FLASH_LITE,
      system: 'Meaning',
      input: '{}',
      schema,
      maxOutputTokens: 8_000,
    });
    expect((meaningBody25.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
      thinkingBudget: 512,
    });
    expect(thinkingBudgetFor(PURPOSE_ORIGINAL_NAME, GEMINI_FLASH_LITE)).toBe(0);
    expect(thinkingBudgetFor(PURPOSE_READING, GEMINI_FLASH_LITE)).toBe(0);
    expect(thinkingBudgetFor(PURPOSE_MEANING, GEMINI_FLASH_LITE)).toBe(512);

    // Background with google_search and includeResponseSchema=false (for scoped 400 retry)
    const retryBody = buildGeminiRequestBody({
      purpose: PURPOSE_BACKGROUND,
      model: GEMINI_35_FLASH_LITE,
      system: 'Research song',
      input: '{"title":"Test"}',
      schema,
      maxOutputTokens: 4_000,
      useGoogleSearch: true,
      includeResponseSchema: false,
    });
    expect(retryBody.tools).toEqual([{ google_search: {} }]);
    const retryCfg = retryBody.generationConfig as Record<string, unknown>;
    expect(retryCfg.responseMimeType).toBeUndefined();
    expect(retryCfg.responseSchema).toBeUndefined();
  });

  describe('Gemini 4 (gemini-helium, gemini-4-neon)', () => {
    const ALL_PURPOSES = [
      PURPOSE_TRANSLATE,
      PURPOSE_READING,
      PURPOSE_FURIGANA,
      PURPOSE_BACKGROUND,
      PURPOSE_MEANING,
      PURPOSE_ORIGINAL_NAME,
    ];
    const schema = {
      type: 'object',
      properties: { found: { type: 'boolean' } },
      required: ['found'],
      additionalProperties: false,
    };
    // Inspect the serialized wire payload, not the in-memory object.
    const wire = (model: GeminiModelId, purpose: string, maxOutputTokens = 16_000, useGoogleSearch = false) =>
      JSON.parse(
        JSON.stringify(
          buildGeminiRequestBody({ purpose, model, system: 's', input: '{}', schema, maxOutputTokens, useGoogleSearch }),
        ),
      ) as { generationConfig: Record<string, unknown>; tools?: unknown };

    it('allowlists only the two exact model IDs and builds HTTPS endpoints without a key query', () => {
      expect(GEMINI_HELIUM).toBe('gemini-helium');
      expect(GEMINI_4_NEON).toBe('gemini-4-neon');
      expect(buildGeminiEndpoint(GEMINI_HELIUM)).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent',
      );
      expect(buildGeminiEndpoint(GEMINI_4_NEON)).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent',
      );
      expect(sanitizeGeminiModel(GEMINI_HELIUM)).toBe(GEMINI_HELIUM);
      expect(sanitizeGeminiModel(GEMINI_4_NEON)).toBe(GEMINI_4_NEON);
      for (const bad of ['gemini-4-carbon', 'gemini-4-helium', 'gemini-helium?key=x', 'gemini-4-neon/../x', 'GEMINI-HELIUM']) {
        expect(isAllowedGeminiModel(bad)).toBe(false);
        expect(() => buildGeminiEndpoint(bad)).toThrow();
        expect(sanitizeGeminiModel(bad)).toBe(GEMINI_35_FLASH_LITE);
      }
    });

    it('sends thinkingLevel without thinkingBudget or sampling params, and never MINIMAL for Neon', () => {
      for (const purpose of ALL_PURPOSES) {
        const minimal = purpose === PURPOSE_READING || purpose === PURPOSE_ORIGINAL_NAME;
        for (const model of [GEMINI_HELIUM, GEMINI_4_NEON] as const) {
          const { generationConfig } = wire(model, purpose);
          expect(generationConfig.thinkingConfig).toEqual({
            thinkingLevel: minimal && model === GEMINI_HELIUM ? 'MINIMAL' : 'LOW',
          });
          expect(generationConfig).not.toHaveProperty('temperature');
          expect(generationConfig).not.toHaveProperty('topP');
          expect(generationConfig).not.toHaveProperty('topK');
          expect(generationConfig.responseMimeType).toBe('application/json');
          expect(JSON.stringify(generationConfig.responseSchema)).not.toContain('additionalProperties');
        }
      }
    });

    it('keeps the 3.5 and 2.5 Flash-Lite payloads unchanged', () => {
      expect(wire(GEMINI_35_FLASH_LITE, PURPOSE_READING).generationConfig).toMatchObject({
        maxOutputTokens: 16_000,
        temperature: 0.1,
        thinkingConfig: { thinkingLevel: 'MINIMAL' },
      });
      expect(wire(GEMINI_35_FLASH_LITE, PURPOSE_TRANSLATE).generationConfig).toMatchObject({
        maxOutputTokens: 17_024,
        temperature: 0.3,
        thinkingConfig: { thinkingLevel: 'LOW' },
      });
      expect(wire(GEMINI_FLASH_LITE, PURPOSE_MEANING).generationConfig).toMatchObject({
        maxOutputTokens: 16_512,
        temperature: 0.4,
        thinkingConfig: { thinkingBudget: 512 },
      });
    });

    it('reserves thinking headroom but never exceeds the 65,536 output cap', () => {
      for (const model of [GEMINI_HELIUM, GEMINI_4_NEON] as const) {
        expect(wire(model, PURPOSE_BACKGROUND, 4_000).generationConfig.maxOutputTokens).toBe(8_096);
        expect(wire(model, PURPOSE_TRANSLATE, 65_000).generationConfig.maxOutputTokens).toBe(65_536);
        expect(wire(model, PURPOSE_TRANSLATE, 200_000).generationConfig.maxOutputTokens).toBe(65_536);
      }
      expect(wire(GEMINI_HELIUM, PURPOSE_READING, 8_000).generationConfig.maxOutputTokens).toBe(8_000);
    });

    it('offers Google Search grounding by tier and counts every distinct query', () => {
      expect(geminiGroundingAvailable(GEMINI_HELIUM, true)).toBe(false);
      expect(geminiGroundingAvailable(GEMINI_HELIUM, false)).toBe(true);
      expect(geminiGroundingAvailable(GEMINI_4_NEON, true)).toBe(false);
      expect(geminiGroundingAvailable(GEMINI_4_NEON, false)).toBe(true);
      expect(geminiGroundingAvailable(GEMINI_35_FLASH_LITE, true)).toBe(false);
      expect(geminiGroundingAvailable(GEMINI_35_FLASH_LITE, false)).toBe(true);
      expect(geminiGroundingAvailable(GEMINI_FLASH_LITE, true)).toBe(true);
      expect(wire(GEMINI_4_NEON, PURPOSE_BACKGROUND, 4_000, true).tools).toEqual([{ google_search: {} }]);

      for (const [requested, modelVersion] of [
        [GEMINI_HELIUM, undefined],
        [GEMINI_HELIUM, 'unexpected-version-name'],
        [GEMINI_4_NEON, 'gemini-4-neon-001'],
      ] as const) {
        const meta = extractGeminiResponseMeta(
          JSON.stringify({
            ...(modelVersion ? { modelVersion } : {}),
            candidates: [{ finishReason: 'STOP', groundingMetadata: { webSearchQueries: ['a', 'A', 'b', 'c'] } }],
          }),
          requested,
        );
        expect(meta.searches).toBe(3);
      }
    });
  });

  it('filters out thought=true parts and strips markdown code fences when extracting text', () => {
    const raw = JSON.stringify({
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            parts: [
              { thought: true, text: 'Let me think step by step about {bad json' },
              { text: '```json\n{"source_language":"ja","declined_reason":"","translations":[{"i":0,"t":"안녕"}]}\n```' },
            ],
          },
        },
      ],
    });

    const extracted = extractGeminiText(raw);
    expect(extracted).toBe('{"source_language":"ja","declined_reason":"","translations":[{"i":0,"t":"안녕"}]}');
    expect(() => JSON.parse(extracted!)).not.toThrow();
    expect(stripCodeFences('```\n{"a":1}\n```')).toBe('{"a":1}');
  });

  it('extracts modelVersion, maps refusals, and counts distinct search queries (3.5) vs max 1 prompt (2.5-lite) (P1-02, P1-03)', () => {
    for (const reason of ['RECITATION', 'SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII']) {
      const meta = extractGeminiResponseMeta(
        JSON.stringify({
          candidates: [{ finishReason: reason, content: { parts: [] } }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 0 },
        }),
      );
      expect(meta.isRefusal).toBe(true);
      expect(meta.stopReason).toBe(reason);
      expect(meta.refusalCategory).toBe(reason);
    }

    const promptBlocked = extractGeminiResponseMeta(
      JSON.stringify({
        promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
      }),
    );
    expect(promptBlocked.isRefusal).toBe(true);
    expect(promptBlocked.stopReason).toBe('PROHIBITED_CONTENT');
    expect(promptBlocked.refusalCategory).toBe('PROHIBITED_CONTENT');

    // Gemini 3.5: deduplicates non-empty queries and sanitizes modelVersion
    const okMeta35 = extractGeminiResponseMeta(
      JSON.stringify({
        modelVersion: 'gemini-3.5-flash-lite-001',
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ text: '{}' }] },
            groundingMetadata: {
              webSearchQueries: ['  Query A  ', 'query a', '', '   ', 'Query B'],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 120,
          candidatesTokenCount: 40,
          thoughtsTokenCount: 15,
          cachedContentTokenCount: 20,
        },
      }),
      GEMINI_35_FLASH_LITE,
    );
    expect(okMeta35.isRefusal).toBe(false);
    expect(okMeta35.modelVersion).toBe('gemini-3.5-flash-lite-001');
    expect(okMeta35.searches).toBe(2);
    expect(okMeta35.inputTokens).toBe(120);
    expect(okMeta35.outputTokens).toBe(40);
    expect(okMeta35.thoughtsTokens).toBe(15);
    expect(okMeta35.cacheRead).toBe(20);

    // Gemini 2.5 Flash-Lite: caps search count at 1 grounded prompt per request regardless of query list size
    const okMeta25 = extractGeminiResponseMeta(
      JSON.stringify({
        modelVersion: 'gemini-2.5-flash-lite-001',
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ text: '{}' }] },
            groundingMetadata: {
              webSearchQueries: ['Query 1', 'Query 2', 'Query 3'],
            },
          },
        ],
      }),
      GEMINI_FLASH_LITE,
    );
    expect(okMeta25.searches).toBe(1);
    expect(okMeta25.modelVersion).toBe('gemini-2.5-flash-lite-001');
  });

  it('strictly validates HTTPS Grounding hosts and rejects spoofed titles, non-HTTPS URIs, and arbitrary redirect titles (P1-08)', () => {
    const domains = parseGroundingDomains({
      groundingChunks: [
        // Real HTTPS URL host MUST beat dot-containing spoofed web.title
        {
          web: {
            title: 'spoofed.evil.com',
            uri: 'https://www.wikipedia.org/wiki/Test_Song',
          },
        },
        // Non-HTTPS URL must be rejected even if title looks like a domain
        {
          web: {
            title: 'namu.wiki',
            uri: 'http://insecure.example.com/page',
          },
        },
        // Empty/invalid URL must be rejected
        {
          web: {
            title: 'vocadb.net',
            uri: '',
          },
        },
        // Vertex redirect with arbitrary page title / lyric sentence MUST be rejected
        {
          web: {
            title: '完璧で究極のアイドル - 가사 인용 문장',
            uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AbCdEf123',
          },
        },
        // Vertex redirect with bare validated public hostname is accepted
        {
          web: {
            title: 'www.namu.wiki',
            uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/ValidHost1',
          },
        },
        // Vertex redirect claiming localhost or vertexaisearch itself is rejected
        {
          web: {
            title: 'localhost',
            uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/Local1',
          },
        },
      ],
    });
    expect(domains).toEqual(['wikipedia.org', 'namu.wiki']);
  });

  it('strictly parses RFC 9110 Retry-After and falls back on signed, overflowing, or invalid headers (P2-02)', () => {
    const now = Date.parse('2026-12-19T00:00:00Z');
    const detailBody = JSON.stringify({
      error: {
        status: 'RESOURCE_EXHAUSTED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '18.5s' }],
      },
    });
    const msgBody = JSON.stringify({
      error: { message: 'Quota exceeded. Please retry in 22s.' },
    });

    // Valid unsigned integer seconds & clamping to 1..300s
    expect(parseGeminiRetryDelayMs('42', detailBody, 1, now)).toBe(42_000);
    expect(parseGeminiRetryDelayMs('0', detailBody, 1, now)).toBe(1_000);
    expect(parseGeminiRetryDelayMs('999', detailBody, 1, now)).toBe(300_000);
    // Valid future IMF-fixdate HTTP-date
    expect(parseGeminiRetryDelayMs('Sat, 19 Dec 2026 00:00:25 GMT', detailBody, 1, now)).toBe(25_000);

    // Signed integers (-1, +5), overflowing integer (>MAX_SAFE_INTEGER), ISO string, and impossible calendar date
    // MUST fall back to JSON retryDelay instead of masking it!
    for (const malformed of [
      '-1',
      '+5',
      '99999999999999999999',
      '2026-12-20T00:00:00Z',
      'Mon, 30 Feb 2026 00:00:25 GMT',
      'not-a-valid-date',
    ]) {
      expect(parseGeminiRetryDelayMs(malformed, detailBody, 1, now)).toBe(18_500);
    }

    // Message hint fallback when header & JSON details absent
    expect(parseGeminiRetryDelayMs('-1', msgBody, 1, now)).toBe(22_000);

    // Backoff schedule fallback (15s -> 30s -> 60s)
    expect(parseGeminiRetryDelayMs(null, '{}', 1, now)).toBe(15_000);
    expect(parseGeminiRetryDelayMs(null, '{}', 2, now)).toBe(30_000);
    expect(parseGeminiRetryDelayMs(null, '{}', 3, now)).toBe(60_000);
    expect(parseGeminiRetryDelayMs(null, '{}', 9, now)).toBe(60_000);
  });

  it('matches isGeminiSearchSchemaConflict ONLY on google_search + structured output 400 errors (P2-03)', () => {
    expect(
      isGeminiSearchSchemaConflict(
        400,
        JSON.stringify({
          error: { status: 'INVALID_ARGUMENT', message: 'responseSchema is not supported with google_search tool' },
        }),
      ),
    ).toBe(true);
    expect(
      isGeminiSearchSchemaConflict(
        400,
        JSON.stringify({
          error: { status: 'INVALID_ARGUMENT', message: 'Controlled generation cannot be used with search grounding' },
        }),
      ),
    ).toBe(true);
    // Unrelated 400 errors must NOT trigger retry
    expect(
      isGeminiSearchSchemaConflict(
        400,
        JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'Request payload too large' } }),
      ),
    ).toBe(false);
    expect(
      isGeminiSearchSchemaConflict(
        400,
        JSON.stringify({ error: { status: 'FAILED_PRECONDITION', message: 'responseSchema not supported with tool' } }),
      ),
    ).toBe(false);
    expect(isGeminiSearchSchemaConflict(500, '{"error":{"message":"responseSchema not supported with tool"}}')).toBe(
      false,
    );
  });

  it('extracts only allowlisted gRPC error codes and never leaks arbitrary upstream error text', () => {
    expect(
      extractSafeGeminiErrorCode(
        JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'secret AIzaSy123 leaked?' } }),
        429,
      ),
    ).toBe('RESOURCE_EXHAUSTED');

    expect(
      extractSafeGeminiErrorCode(
        JSON.stringify({ error: { status: 'CUSTOM_ARBITRARY_SECRET', message: 'lyric line leaked' } }),
        400,
      ),
    ).toBe('http_400');
  });
});
