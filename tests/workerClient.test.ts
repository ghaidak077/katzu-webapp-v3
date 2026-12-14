import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WorkerClient, mapRedemptionReasonToArabic } from '../src/lib/api/workerClient';
import { reconcileEntitlement } from '../src/lib/entitlement/reconcile';

// The gloss language follows the UI language; pin it here so this payload test
// does not depend on the machine's navigator locale.
vi.mock('@/lib/i18n/languagePreference', () => ({
  currentLanguagePair: () => ({ uiLanguage: 'ar', targetLanguage: 'de' }),
}));

describe('WorkerClient API Contract Integration', () => {
  let client: WorkerClient;
  const mockBaseUrl = 'https://mock-worker.test';

  beforeEach(() => {
    client = new WorkerClient(mockBaseUrl);
    vi.restoreAllMocks();
  });

  it('maps redemption error codes to localized Arabic messages', () => {
    expect(mapRedemptionReasonToArabic('missing_id_token')).toContain('تسجيل الدخول');
    expect(mapRedemptionReasonToArabic('invalid_signature')).toContain('غير صالح');
    expect(mapRedemptionReasonToArabic('already_redeemed')).toContain('مسبقاً');
    expect(mapRedemptionReasonToArabic('malformed')).toContain('DE-1M-');
  });

  it('does not send referral requests when no worker origin is configured', async () => {
    // With an empty origin `${baseUrl}/referral/info` collapses to a same-origin
    // `/referral/info`, which every host answers with a 404 — measured as four
    // failed requests on `/app/profile`. The client must refuse to send it.
    const unconfigured = new WorkerClient('');
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;

    await expect(unconfigured.getReferralInfo()).resolves.toBeNull();
    const claim = await unconfigured.claimReferral('FRIEND123');
    expect(claim.success).toBe(false);
    expect(claim.errorCode).toBe('WORKER_URL_MISSING');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('formats /ai/turn payload to snake_case matching cloudflare-unified-worker.js', async () => {
    let capturedBody: any = null;

    global.fetch = vi.fn().mockImplementation(async (url: string, options: any) => {
      if (url.endsWith('/ai/turn')) {
        capturedBody = JSON.parse(options.body);
        return {
          ok: true,
          json: async () => ({
            reply_de: 'Guten Tag! Wie kann ich Ihnen helfen?',
            reply_ar: 'يوم سعيد! كيف يمكنني مساعدتك؟',
            evaluation: {
              is_correct: false,
              original_mistake: 'Ich will ein Kaffee',
              corrected_german: 'Ich möchte einen Kaffee, bitte.',
              grammar_rule: 'Akkusativ mit möchten',
              grammar_id: 'g_articles_a1',
              explanation_ar: 'القهوة اسم مذكر (der Kaffee) ويأتي مفعولاً به منصباً في حالة الأكوزاتيف (einen Kaffee).',
              positive_note_ar: 'محاولة ممتازة! طلب القهوة من أهم المهارات اليومية.',
            },
            grammar_reference: {
              id: 'g_articles_a1',
              title_ar: 'أدوات التعريف',
              rule_ar: 'يتغير شكل أداة الاسم المذكر في المفعول به.',
              rule_de: 'Der maskuline Artikel verändert sich im Akkusativ.',
              example_de: 'Ich möchte einen Kaffee.',
            },
          }),
        };
      }
      return { ok: false };
    });

    const response = await client.sendTurn({
      scenarioId: 'cafe_order',
      scenarioTitle: 'Im Café bestellen',
      persona: 'Barista katze',
      cefrLevel: 'A1',
      userMessage: 'Ich will ein Kaffee',
      vocabularyContext: [...Array.from({ length: 14 }, (_, index) => `Wort ${index}`), 'x'.repeat(100)],
      grammarId: 'g_articles_a1',
      history: [
        { sender: 'KATZU', text: 'Hallo!' },
        { sender: 'USER', text: 'Hallo Barista' },
      ],
    });

    // Check payload structure sent to worker
    expect(capturedBody).toBeDefined();
    expect(capturedBody.scenario_id).toBe('cafe_order');
    expect(capturedBody.scenario_title).toBe('Im Café bestellen');
    expect(capturedBody.cefr_level).toBe('A1');
    expect(capturedBody.user_message).toBe('Ich will ein Kaffee');
    expect(capturedBody.mode).toBe('roleplay');
    expect(capturedBody.vocabulary_context).toHaveLength(12);
    expect(capturedBody.vocabulary_context.every((term: string) => term.length <= 80)).toBe(true);
    expect(capturedBody.grammar_id).toBe('g_articles_a1');
    expect(capturedBody.history).toEqual([
      { role: 'model', text: 'Hallo!' },
      { role: 'user', text: 'Hallo Barista' },
    ]);

    // Check returned response parsing
    expect(response.germanReply).toBe('Guten Tag! Wie kann ich Ihnen helfen?');
    expect(response.arabicTranslation).toBe('يوم سعيد! كيف يمكنني مساعدتك؟');
    expect(response.isCorrect).toBe(false);
    expect(response.mistakeSegment).toBe('Ich will ein Kaffee');
    expect(response.correctedSegment).toBe('Ich möchte einen Kaffee, bitte.');
    expect(response.grammarRule).toBe('Akkusativ mit möchten');
    expect(response.grammarId).toBe('g_articles_a1');
    expect(response.grammarReference?.titleAr).toBe('أدوات التعريف');
    expect(response.explanationAr).toContain('الأكوزاتيف');
    expect(response.positiveNoteAr).toContain('محاولة ممتازة');
  });

  it.each([
    [401, 'انتهت جلسة الدخول', 'UNAUTHENTICATED'],
    [429, 'تم تجاوز الحد الأقصى', 'RATE_LIMIT_EXCEEDED'],
    [503, 'خدمة المحادثة غير متاحة', 'SERVICE_UNAVAILABLE'],
    [502, 'تعذر توليد رد الذكاء الاصطناعي', 'AI_TURN_HTTP_ERROR'],
    [504, 'استغرق توليد الرد وقتاً طويلاً', 'AI_TURN_HTTP_ERROR'],
  ])('localizes /ai/turn HTTP %i failures without exposing upstream text', async (status, expectedMessage, expectedCode) => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status,
      json: async () => ({ error: 'provider_failure', message: 'raw upstream provider exception' }),
    });

    await expect(client.sendTurn({
      scenarioId: 'cafe_order',
      scenarioTitle: 'Im Café bestellen',
      userMessage: 'Ich möchte einen Kaffee.',
      history: [],
      cefrLevel: 'A1',
    })).rejects.toMatchObject({
      message: expect.stringContaining(expectedMessage),
      code: expectedCode,
    });
  });

  it('rejects a malformed successful /ai/turn response with an actionable Arabic error', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ reply_de: '', reply_ar: '', evaluation: { is_correct: 'yes' } }),
    });

    await expect(client.sendTurn({
      scenarioId: 'cafe_order',
      scenarioTitle: 'Im Café bestellen',
      userMessage: 'Ich möchte einen Kaffee.',
      history: [],
      cefrLevel: 'A1',
    })).rejects.toMatchObject({
      message: expect.stringContaining('تعذر التحقق من رد المحادثة'),
      code: 'INVALID_AI_RESPONSE',
      status: 502,
    });
  });

  it('formats /ai/hints payload and returns mapped hints', async () => {
    let capturedBody: any = null;

    global.fetch = vi.fn().mockImplementation(async (url: string, options: any) => {
      if (url.endsWith('/ai/hints')) {
        capturedBody = JSON.parse(options.body);
        return {
          ok: true,
          json: async () => ({
            hints: [
              { german: 'Einen Kaffee, bitte.', translation_ar: 'فنجان قهوة من فضلك.' },
              { german: 'Was kostet das?', translation_ar: 'كم سعر هذا؟' },
            ],
          }),
        };
      }
      return { ok: false };
    });

    const hints = await client.fetchHints({
      scenarioTitle: 'Im Café',
      cefrLevel: 'A1',
      lastAiReply: 'Was darf es sein?',
      history: [
        { role: 'model', text: 'one' },
        { role: 'user', text: 'two' },
        { role: 'model', text: 'three' },
        { role: 'user', text: 'four' },
        { role: 'model', text: 'five' },
      ],
    });

    expect(capturedBody).toEqual({
      scenario_title: 'Im Café',
      cefr_level: 'A1',
      last_ai_reply: 'Was darf es sein?',
      history: [
        { role: 'user', text: 'two' },
        { role: 'model', text: 'three' },
        { role: 'user', text: 'four' },
        { role: 'model', text: 'five' },
      ],
      mode: 'hints',
      // The glosses come back in the learner's own language. The test pins Arabic
      // explicitly so the assertion does not depend on the device locale.
      native_lang: 'ar',
    });

    expect(hints.length).toBe(2);
    expect(hints[0]).toEqual({
      german: 'Einen Kaffee, bitte.',
      arabic: 'فنجان قهوة من فضلك.',
    });
  });

  it('handles /verify code redemption accurately', async () => {
    global.fetch = vi.fn().mockImplementation(async (url: string, options: any) => {
      if (url.endsWith('/verify')) {
        const body = JSON.parse(options.body);
        if (body.code === 'DE-6M-ABCD1234-5678EFGH') {
          return {
            ok: true,
            json: async () => ({
              valid: true,
              months: 6,
              expiresAt: '2026-10-01T00:00:00.000Z',
              email: 'user@example.com',
            }),
          };
        }
        return {
          ok: false,
          json: async () => ({
            valid: false,
            reason: 'invalid_signature',
          }),
        };
      }
      return { ok: false };
    });

    // Phase 1.1b: credentials are session tokens (sess_*) — raw ID tokens are refused.
    const validRes = await client.verifyCode('de-6m-abcd1234-5678efgh', 'sess_valid_session_token');
    expect(validRes.success).toBe(true);
    expect(validRes.valid).toBe(true);
    expect(validRes.months).toBe(6);
    expect(validRes.expiresAt).toBe('2026-10-01T00:00:00.000Z');

    const invalidRes = await client.verifyCode('INVALID_CODE', 'sess_valid_session_token');
    expect(invalidRes.success).toBe(false);
    expect(invalidRes.reason).toBe('invalid_signature');
    expect(invalidRes.error).toBeDefined();
  });

  it('handles /check-status subscription endpoint', async () => {
    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/check-status')) {
        return {
          ok: true,
          json: async () => ({
            active: true,
            days_remaining: 45,
            server_time: '2026-04-15T12:00:00.000Z',
            expiresAt: '2026-05-30T12:00:00.000Z',
          }),
        };
      }
      return { ok: false };
    });

    const status = await client.checkSubscriptionStatus('sess_user_session_token');
    expect(status.active).toBe(true);
    expect(status.daysRemaining).toBe(45);
    expect(status.expiresAt).toBe('2026-05-30T12:00:00.000Z');
  });

  it('never downgrades a paid plan when /check-status answers 200 with an error body', async () => {
    // A dead 30-day session used to arrive as `200 {active:false, reason}`. `res.ok`
    // alone made that look like an answer, so a learner whose subscription ran to
    // 2027 was shown the free plan the day the token expired.
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ active: false, reason: 'invalid_id_token' }),
    });
    const status = await client.checkSubscriptionStatus('sess_expired_session_token');
    expect(status.checked).toBe(false);
    // The stored plan stands, because an unanswered question changes nothing.
    expect(
      reconcileEntitlement(status, {
        isSubscriptionActive: true,
        subscriptionExpiresAt: '2027-09-25T09:28:05.082Z',
      }),
    ).toBeNull();
  });

  it('handles edge-cached translation via /ai/translate', async () => {
    global.fetch = vi.fn().mockImplementation(async (url: string, options: any) => {
      if (url.endsWith('/ai/translate')) {
        return {
          ok: true,
          json: async () => ({ translation_ar: 'شكراً جزيلاً' }),
        };
      }
      return { ok: false };
    });

    const translation = await client.translateText('Vielen Dank');
    expect(translation).toBe('شكراً جزيلاً');
  });

  it('recovers an opener translation whose first attempt raced the session token', async () => {
    let calls = 0;
    const sentAuth: Array<string | undefined> = [];
    // The scenario opener's Arabic is fetched at mount, and the session-token
    // exchange can still be in flight. The retry is what covers that: it
    // re-resolves the credential, so the second call carries the token the first
    // one left without — which is the difference between a translated first
    // bubble and "no translation" on every fresh conversation.
    let storedToken: string | undefined;
    vi.spyOn(await import('../src/lib/db/katzuDb'), 'db', 'get').mockReturnValue({
      users: { get: async () => ({ sessionToken: storedToken }) },
    } as any);

    global.fetch = vi.fn().mockImplementation(async (url: string, options: any) => {
      if (!url.endsWith('/ai/translate')) return { ok: false };
      sentAuth.push(options.headers.Authorization);
      calls += 1;
      if (calls === 1) {
        storedToken = 'sess_minted_at_mount';
        return { ok: false, status: 401 };
      }
      return { ok: true, json: async () => ({ translation_ar: 'مرحباً! أهلاً بك. هذه هي الشقة.' }) };
    });

    const translation = await client.translateTextReliable('Hallo! Willkommen. Das ist die Wohnung.', { delays: [0, 0] });
    expect(calls).toBe(2);
    expect(sentAuth[0]).toBeUndefined();
    expect(sentAuth[1]).toBe('Bearer sess_minted_at_mount');
    expect(translation).toBe('مرحباً! أهلاً بك. هذه هي الشقة.');
  });

  it('gives up after the configured attempts and reports a failure instead of inventing one', async () => {
    let calls = 0;
    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (!url.endsWith('/ai/translate')) return { ok: false };
      calls += 1;
      return { ok: false, status: 502 };
    });

    // A wrong translation is worse than none, and a stalled one is worse than a
    // retry button — so the attempts are bounded.
    expect(await client.translateTextReliable('Hallo!', { delays: [0, 0] })).toBe('');
    expect(calls).toBe(3);
  });

  it('keeps queued progress when the worker answers 200 with an error body', async () => {
    const deleted: number[] = [];
    const queued = [{ id: 7, ownerAccountId: 'test-account', payload: { stats: { level: 'A1' } }, attempts: 0, nextRetryAt: 0 }];
    vi.spyOn(await import('../src/lib/db/katzuDb'), 'db', 'get').mockReturnValue({
      users: { get: async () => ({ accountId: 'test-account', sessionToken: 'sess_stored_session_token' }) },
      transaction: async (_mode: string, _tables: unknown[], run: () => Promise<void>) => run(),
      sync_queue: {
        where: () => ({ belowOrEqual: () => ({ toArray: async () => queued }) }),
        delete: async (id: number) => { deleted.push(id); },
        update: async () => 1,
      },
    } as any);

    // The legacy worker said 200 + { error: "invalid_id_token" } for an expired
    // session. `res.ok` alone made this look like a stored payload.
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ error: 'invalid_id_token' }),
    });
    await client.flushPendingSync();
    expect(deleted).toEqual([]);

    // A genuinely stored payload is still cleared, so the guard is not a leak.
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, updated_at: Date.now() }),
    });
    await client.flushPendingSync();
    expect(deleted).toEqual([7]);
  });

  it('exchanges Google ID token for session token via /auth/session', async () => {
    let capturedUrl = '';
    let capturedBody: any = null;

    global.fetch = vi.fn().mockImplementation(async (url: string, options: any) => {
      capturedUrl = url;
      capturedBody = JSON.parse(options.body);
      return {
        ok: true,
        json: async () => ({
          session_token: 'mock_jwt_session_token_xyz',
          expires_in: 2592000,
        }),
      };
    });

    const result = await client.exchangeGoogleToken('google_credential_id_token_123');
    expect(capturedUrl).toBe('https://mock-worker.test/auth/session');
    // `source` is the `?src=` channel tag, carried so the account records where
    // it came from. It is `null` with no tag held, and the Worker sanitises it
    // again before writing — a client cannot widen what it accepts.
    expect(capturedBody).toEqual({ id_token: 'google_credential_id_token_123', source: null });
    expect(result).toEqual({
      session_token: 'mock_jwt_session_token_xyz',
      expires_in: 2592000,
    });
  });

  it('ignores an unlinked or malformed grammar reference in a turn response', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        reply_de: 'Guten Tag!',
        reply_ar: 'نهارك سعيد!',
        evaluation: { is_correct: false, grammar_id: 'invalid/id' },
        grammar_reference: { id: 'different', title_ar: 'بيانات غير مرتبطة' },
      }),
    });

    const response = await client.sendTurn({
      scenarioId: 'cafe_order',
      scenarioTitle: 'Im Café',
      userMessage: 'Ich möchte ein Kaffee',
      history: [],
      cefrLevel: 'A1',
    });

    expect(response.grammarId).toBeUndefined();
    expect(response.grammarReference).toBeUndefined();
  });

  it('attaches Authorization Bearer header and session_id on /ai/turn', async () => {
    // Phase 1.1b: credential comes from the stored session token (never a raw ID token).
    vi.spyOn(await import('../src/lib/db/katzuDb'), 'db', 'get').mockReturnValue({
      users: { get: async () => ({ sessionToken: 'sess_stored_session_token' }), update: async () => 1 },
    } as any);
    let capturedHeaders: any = null;
    let capturedBody: any = null;

    global.fetch = vi.fn().mockImplementation(async (url: string, options: any) => {
      capturedHeaders = options.headers;
      capturedBody = JSON.parse(options.body);
      return {
        ok: true,
        json: async () => ({
          reply_de: 'Hallo!',
          reply_ar: 'مرحباً!',
          evaluation: { is_correct: true },
        }),
      };
    });

    await client.sendTurn({
      scenarioId: 'cafe',
      scenarioTitle: 'Im Café',
      userMessage: 'Guten Tag',
      history: [],
      cefrLevel: 'A1',
      sessionId: 'sess_123456789_abcdef',
      isFinalTurn: true,
    });

    expect(capturedHeaders['Authorization']).toBe('Bearer sess_stored_session_token');
    expect(capturedBody.session_id).toBe('sess_123456789_abcdef');
    expect(capturedBody.id_token).toBeUndefined();
    expect(capturedBody.is_final_turn).toBe(true);
  });
});

/**
 * Regression cover for the translate path (P0.1).
 *
 * The `net::ERR_ABORTED` seen in the field was never a missing timeout or a
 * missing retry — `fetchWithTimeout` and `translateTextReliable` have both
 * existed since V19 — so nothing here repairs a defect. It pins the behaviour
 * that makes the field symptom harmless: a failed or aborted attempt is retried
 * twice with the 500/1500 backoff and then degrades to `''`, which both call
 * sites turn into the visible Arabic retry affordance. Without these tests that
 * was true only by inspection.
 */
describe('translation reliability', () => {
  let client: WorkerClient;

  const gloss = (ar: string) => ({ ok: true, json: async () => ({ translation_ar: ar }) });
  const netFail = () => new TypeError('Failed to fetch');

  beforeEach(() => {
    client = new WorkerClient('https://mock-worker.test');
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the gloss on the first attempt and does not retry', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(gloss('صباح الخير'));
    global.fetch = fetchSpy as unknown as typeof fetch;

    await expect(client.translateTextReliable('Guten Morgen')).resolves.toBe('صباح الخير');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('retries after a failed attempt and returns the gloss from the retry', async () => {
    const fetchSpy = vi.fn()
      .mockRejectedValueOnce(netFail())
      .mockResolvedValueOnce(gloss('صباح الخير'));
    global.fetch = fetchSpy as unknown as typeof fetch;

    await expect(client.translateTextReliable('Guten Morgen')).resolves.toBe('صباح الخير');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('makes exactly three attempts, then gives up without throwing', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn().mockRejectedValue(netFail());
    global.fetch = fetchSpy as unknown as typeof fetch;

    const pending = client.translateTextReliable('Guten Morgen');
    await vi.advanceTimersByTimeAsync(10_000);

    // `''` is the contract: both callers read empty as "say so and offer retry".
    await expect(pending).resolves.toBe('');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('waits 500ms then 1500ms between the three attempts', async () => {
    vi.useFakeTimers();
    let last = Date.now();
    const gaps: number[] = [];
    global.fetch = vi.fn().mockImplementation(async () => {
      const now = Date.now();
      gaps.push(now - last);
      last = now;
      throw netFail();
    }) as unknown as typeof fetch;

    const pending = client.translateTextReliable('Guten Morgen');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toBe('');

    expect(gaps).toHaveLength(3);
    expect(gaps[1]).toBeGreaterThanOrEqual(500);
    expect(gaps[2]).toBeGreaterThanOrEqual(1500);
  });

  it('aborts a hung request at the AI timeout instead of waiting forever', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    // The double must reject on abort the way a real fetch does. A promise that
    // simply never settles would hang here and prove nothing (APP-MAP §11.7).
    global.fetch = vi.fn().mockImplementation((_url: string, init: any) => {
      signal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    }) as unknown as typeof fetch;

    const pending = client.translateTextReliable('Guten Morgen');
    // Three attempts x the 30s AI timeout, plus the 500/1500 backoff.
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(pending).resolves.toBe('');
    expect(signal?.aborted).toBe(true);
  });

  it('blanks an empty request without spending a network call', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;

    const pending = client.translateTextReliable('   ');
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(pending).resolves.toBe('');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
