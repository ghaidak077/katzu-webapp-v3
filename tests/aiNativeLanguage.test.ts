import { describe, expect, it } from 'vitest';
import { handleChatTurnRoute, handleLexemeRoute, handleTranslateRoute } from '../cloudflare-ai-chat.js';
import { handleHintsRoute } from '../cloudflare-hints.js';
import { handleAskRoute } from '../cloudflare-ask.js';
import { handleWritingRoute } from '../cloudflare-writing.js';

/**
 * The AI's words reach the learner in the learner's language.
 *
 * WHAT THIS PROVES WITHOUT A PROVIDER KEY
 * Every route here is driven through its real handler with `callAiRouter`
 * stubbed: the stub captures the exact prompt the route would have sent and
 * returns the JSON a model would send back for that prompt. So the assertions are
 * about the product's own behaviour — the prompt it writes and the response it
 * ships — not about a model's mood on a given day:
 *
 *   - an Arabic request sends the SHIPPED prompt, byte for byte (the golden
 *     strings below are the pre-change text), and ships the Arabic reply as is;
 *   - an English or Indonesian request asks for that language, contains no
 *     Arabic instruction, and ships that language in the same wire fields
 *     (`reply_ar`, `translation_ar`, `ar`) the client already reads;
 *   - the KV caches are keyed by language, so one language can never be served
 *     from the other's cache entry;
 *   - the hints route drops a gloss written in the wrong script instead of
 *     rendering Arabic on an English screen.
 *
 * The prompt-building half of `/ai/turn` (byte-identical Arabic, parameterised
 * English/Indonesian) is pinned separately in `tests/turnLanguages.test.ts`.
 */

const CORS = { 'Access-Control-Allow-Origin': '*' };
const ARABIC = /[\u0600-\u06FF]/;

function json(body: unknown, status: number, cors: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(cors as Record<string, string>) },
  });
}

function post(path: string, body: Record<string, unknown>) {
  return new Request(`https://katzu.test${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** The shared KV-backed cache, as the worker injects it. */
function cacheStub() {
  const store = new Map<string, unknown>();
  return {
    store,
    read: async (_env: unknown, ns: string, key: string) => store.get(`${ns}:${key}`) ?? null,
    write: async (_env: unknown, ns: string, key: string, value: unknown) => {
      store.set(`${ns}:${key}`, value);
    },
    keys: () => [...store.keys()],
  };
}

function cleanJson(raw: unknown) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  const text = String(raw).replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return {};
      }
    }
    return {};
  }
}

/** A model stub that records every prompt and answers with a canned body. */
function modelStub(reply: string | ((prompt: string) => string)) {
  const prompts: string[] = [];
  return {
    prompts,
    call: async (payload: any) => {
      // A turn carries its language instruction in `systemInstruction`; the other
      // routes carry it in the single user part. Record both, instruction first.
      const system = Array.isArray(payload?.systemInstruction?.parts)
        ? payload.systemInstruction.parts.map((part: any) => String(part?.text ?? '')).join('')
        : '';
      const user = String(payload?.contents?.[0]?.parts?.[0]?.text ?? '');
      const prompt = system ? `${system}\n\n${user}` : user;
      prompts.push(prompt);
      return typeof reply === 'function' ? reply(prompt) : reply;
    },
  };
}

// ---------------------------------------------------------------------------
// /ai/translate
// ---------------------------------------------------------------------------

const GOLDEN_ARABIC_TRANSLATE = (text: string) =>
  `Translate this German sentence into accurate, natural, idiomatic Modern Standard Arabic.
German: "${text}"
Rules:
- Translate meaning, not word-by-word. Rephrase into the way a native Arabic speaker would naturally say it.
- Never transliterate German words into Arabic letters (e.g. write المحاسبة for Buchhaltung, not بوخهالتونج) — use the established Arabic equivalent term.
- Never use "السلام عليكم" for "Guten Tag"/"Hallo"; use "مرحباً" or "صباح الخير"/"مساء الخير".
- Keep it natural for a learner app: concise, clear MSA, correct grammar and gender.
Respond strictly in JSON:
{ "translation_ar": "string" }`;

function translateDeps(model: ReturnType<typeof modelStub>) {
  const cache = cacheStub();
  return {
    cache,
    value: {
      json,
      hasUsableProvider: () => true,
      authenticateAiRequest: async () => ({}),
      cleanJson,
      readAiCache: cache.read,
      writeAiCache: cache.write,
      validLevels: new Set(['A0', 'A1', 'A2', 'B1', 'B2']),
      callAiRouter: model.call,
    },
  };
}

describe('/ai/translate answers in the learner language', () => {
  it('sends the shipped Arabic prompt, byte for byte, for an Arabic learner', async () => {
    const model = modelStub(JSON.stringify({ translation_ar: 'نهارك سعيد' }));
    const d = translateDeps(model);
    const res = await handleTranslateRoute(
      post('/ai/translate', { text: 'Guten Tag' }),
      {},
      CORS,
      d.value,
    );
    expect(res.status).toBe(200);
    expect(model.prompts[0]).toBe(GOLDEN_ARABIC_TRANSLATE('Guten Tag'));
    expect((await res.json() as any).translation_ar).toBe('نهارك سعيد');
  });

  it('asks for English and carries it back in the same field', async () => {
    const model = modelStub(JSON.stringify({ translation_ar: 'Good day' }));
    const d = translateDeps(model);
    const res = await handleTranslateRoute(
      post('/ai/translate', { text: 'Guten Tag', native_lang: 'en' }),
      {},
      CORS,
      d.value,
    );
    const body = await res.json() as any;
    expect(model.prompts[0]).toContain('idiomatic English');
    expect(model.prompts[0]).toContain('its VALUE must be English');
    expect(model.prompts[0]).not.toMatch(ARABIC);
    // The key is a wire contract; the value is English.
    expect(body.translation_ar).toBe('Good day');
  });

  it('asks for Indonesian for an Indonesian learner', async () => {
    const model = modelStub(JSON.stringify({ translation_ar: 'Selamat siang' }));
    const d = translateDeps(model);
    const res = await handleTranslateRoute(
      post('/ai/translate', { text: 'Guten Tag', native_lang: 'id' }),
      {},
      CORS,
      d.value,
    );
    expect(model.prompts[0]).toContain('idiomatic Indonesian');
    expect((await res.json() as any).translation_ar).toBe('Selamat siang');
  });

  it('never serves one language from the other language cache entry', async () => {
    const model = modelStub((prompt) =>
      JSON.stringify({ translation_ar: prompt.includes('English') ? 'Good day' : 'نهارك سعيد' }),
    );
    const d = translateDeps(model);

    const ar = await (await handleTranslateRoute(post('/ai/translate', { text: 'Guten Tag' }), {}, CORS, d.value)).json() as any;
    const en = await (await handleTranslateRoute(post('/ai/translate', { text: 'Guten Tag', native_lang: 'en' }), {}, CORS, d.value)).json() as any;
    // Second Arabic call is a cache hit, not a third model call.
    const arAgain = await (await handleTranslateRoute(post('/ai/translate', { text: 'Guten Tag' }), {}, CORS, d.value)).json() as any;

    expect(ar.translation_ar).toBe('نهارك سعيد');
    expect(en.translation_ar).toBe('Good day');
    expect(arAgain.cached).toBe(true);
    expect(model.prompts).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// /ai/hints
// ---------------------------------------------------------------------------

const GOLDEN_ARABIC_HINTS = (reply: string) =>
  `An Arabic-speaking learner is practising spoken German. They must answer this line from their conversation partner: "${reply}".
Level: A1. Scenario: Café.
Bounded recent conversation context (at most the last four messages): [].

Give between 2 and 4 German reply options that are DIFFERENT CONVERSATIONAL MOVES available at this exact point — for example: answering the question directly, agreeing, disagreeing, adding more detail, asking a follow-up question, saying they did not understand (clarify), expressing uncertainty, or politely deflecting.
Rules:
- Each option must be a complete, natural sentence at CEFR level A1 — never a fragment or a grammar exercise.
- The options must NOT be rephrasings of one idea. If the partner asked a yes/no question, offer at least one agreement and one disagreement (or a detail-adding answer) — never two ways of saying yes.
- Use only the bounded context given above; do not invent facts about the learner.
- intent must be the move that option makes, chosen from: answer, agree, disagree, add_detail, ask_followup, clarify, express_uncertainty, deflect. Two options may never share the same intent.
- translation_ar must convey the meaning naturally in Modern Standard Arabic (not word-by-word transliteration).
- Never use religious greeting substitutions.
Respond strictly in JSON:
{ "hints": [ { "german": "string", "translation_ar": "string", "intent": "string" } ] }`;

function hintsDeps(model: ReturnType<typeof modelStub>) {
  const cache = cacheStub();
  return {
    cache,
    value: {
      authenticateAiRequest: async () => ({}),
      boundedHistory: (history: unknown) => (Array.isArray(history) ? history.slice(-4) : []),
      hasUsableProvider: () => true,
      readAiCache: cache.read,
      writeAiCache: cache.write,
      callAiRouter: model.call,
      cleanJson,
      json,
    },
  };
}

const hintsBody = (extra: Record<string, unknown> = {}) => ({
  last_ai_reply: 'Möchten Sie einen Kaffee?',
  cefr_level: 'A1',
  scenario_title: 'Café',
  ...extra,
});

describe('/ai/hints glosses follow the learner language', () => {
  it('sends the shipped Arabic prompt, byte for byte, for an Arabic learner', async () => {
    const model = modelStub(
      JSON.stringify({
        hints: [{ german: 'Ja, gerne.', translation_ar: 'نعم، بكل سرور.', intent: 'agree' }],
      }),
    );
    const d = hintsDeps(model);
    const res = await handleHintsRoute(post('/ai/hints', hintsBody()), {}, CORS, d.value);
    const body = await res.json() as any;
    expect(model.prompts[0]).toBe(GOLDEN_ARABIC_HINTS('Möchten Sie einen Kaffee?'));
    expect(body.hints).toHaveLength(1);
    expect(body.hints[0].translation_ar).toBe('نعم، بكل سرور.');
  });

  it('asks for Indonesian and keeps the Indonesian gloss', async () => {
    const model = modelStub(
      JSON.stringify({
        hints: [
          { german: 'Ja, gerne.', translation_ar: 'Ya, dengan senang hati.', intent: 'agree' },
          { german: 'Nein, danke.', translation_ar: 'Tidak, terima kasih.', intent: 'disagree' },
        ],
      }),
    );
    const d = hintsDeps(model);
    const body = await (await handleHintsRoute(post('/ai/hints', hintsBody({ native_lang: 'id' })), {}, CORS, d.value)).json() as any;

    expect(model.prompts[0]).toContain('An Indonesian-speaking learner');
    expect(model.prompts[0]).toContain('naturally in Indonesian');
    expect(model.prompts[0]).not.toMatch(ARABIC);
    expect(body.hints.map((h: any) => h.translation_ar)).toEqual([
      'Ya, dengan senang hati.',
      'Tidak, terima kasih.',
    ]);
  });

  it('drops an Arabic gloss on an English request instead of showing it', async () => {
    const model = modelStub(
      JSON.stringify({
        hints: [
          { german: 'Ja, gerne.', translation_ar: 'نعم، بكل سرور.', intent: 'agree' },
          { german: 'Nein, danke.', translation_ar: 'No, thank you.', intent: 'disagree' },
        ],
      }),
    );
    const d = hintsDeps(model);
    const body = await (await handleHintsRoute(post('/ai/hints', hintsBody({ native_lang: 'en' })), {}, CORS, d.value)).json() as any;

    expect(body.hints).toHaveLength(1);
    expect(body.hints[0].translation_ar).toBe('No, thank you.');
  });

  it('keeps the language out of the cache key collision', async () => {
    const model = modelStub((prompt) =>
      JSON.stringify({
        hints: [
          {
            german: 'Ja, gerne.',
            translation_ar: prompt.includes('English') ? 'Yes, gladly.' : 'نعم، بكل سرور.',
            intent: 'agree',
          },
        ],
      }),
    );
    const d = hintsDeps(model);
    const ar = await (await handleHintsRoute(post('/ai/hints', hintsBody()), {}, CORS, d.value)).json() as any;
    const en = await (await handleHintsRoute(post('/ai/hints', hintsBody({ native_lang: 'en' })), {}, CORS, d.value)).json() as any;
    const arAgain = await (await handleHintsRoute(post('/ai/hints', hintsBody()), {}, CORS, d.value)).json() as any;

    expect(ar.hints[0].translation_ar).toBe('نعم، بكل سرور.');
    expect(en.hints[0].translation_ar).toBe('Yes, gladly.');
    expect(arAgain.cached).toBe(true);
    expect(model.prompts).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// /ai/lexeme
// ---------------------------------------------------------------------------

const GOLDEN_ARABIC_LEXEME = (lemma: string) =>
  `You are a German-Arabic learner's dictionary. Define ONE German word.
Word: "${lemma}"
Rules:
- "ar": the established Arabic equivalent as a native speaker would say it, 1-6 words, never a transliteration into Arabic letters.
- "pos": one of noun, verb, adjective, adverb, pronoun, article, preposition, conjunction, numeral, interjection, particle, proper noun.
- "level": the CEFR level a learner meets it at: A0, A1, A2, B1 or B2.
- "lemma": the dictionary form (infinitive, or noun with its article).
Respond strictly in JSON: { "ar": "string", "pos": "string", "level": "string", "lemma": "string" }`;

function lexemeDeps(model: ReturnType<typeof modelStub>) {
  const cache = cacheStub();
  return {
    cache,
    value: {
      json,
      authenticateAiRequest: async () => ({}),
      readAiCache: cache.read,
      writeAiCache: cache.write,
      callAiRouter: model.call,
      cleanJson,
    },
  };
}

describe('/ai/lexeme defines the word in the learner language', () => {
  it('sends the shipped Arabic dictionary prompt, byte for byte', async () => {
    const model = modelStub(
      JSON.stringify({ ar: 'القهوة', pos: 'noun', level: 'A1', lemma: 'der Kaffee' }),
    );
    const d = lexemeDeps(model);
    const res = await handleLexemeRoute(post('/ai/lexeme', { word: 'Kaffee' }), {}, CORS, d.value);
    expect(model.prompts[0]).toBe(GOLDEN_ARABIC_LEXEME('kaffee'));
    expect((await res.json() as any).ar).toBe('القهوة');
  });

  it('asks for English and returns it in the same field, with its own cache entry', async () => {
    const model = modelStub(
      JSON.stringify({ ar: 'coffee', pos: 'noun', level: 'A1', lemma: 'der Kaffee' }),
    );
    const d = lexemeDeps(model);
    const en = await (await handleLexemeRoute(post('/ai/lexeme', { word: 'Kaffee', native_lang: 'en' }), {}, CORS, d.value)).json() as any;

    expect(model.prompts[0]).toContain("German-English learner's dictionary");
    expect(model.prompts[0]).not.toMatch(ARABIC);
    expect(en.ar).toBe('coffee');
    // A second English lookup is a cache hit; the Arabic entry was never written.
    const again = await (await handleLexemeRoute(post('/ai/lexeme', { word: 'Kaffee', native_lang: 'en' }), {}, CORS, d.value)).json() as any;
    expect(again.cached).toBe(true);
    expect(model.prompts).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// /ai/turn
// ---------------------------------------------------------------------------

function turnDeps(model: ReturnType<typeof modelStub>) {
  return {
    json,
    hasUsableProvider: () => true,
    extractIdToken: () => 'id-token',
    verifyGoogleIdToken: async () => ({ sub: 'acct-1' }),
    checkGlobalRateLimit: async () => ({ allowed: true }),
    validateAiTurnBody: () => ({
      ok: true,
      clean: {
        scenario_id: 'cafe_order',
        cefr_level: 'A1',
        user_message: 'Guten Tag!',
        history: [],
        mode: 'roleplay',
        session_id: 'sess_1',
        sarcasm_level: 'SASSY',
      },
    }),
    resolveScenarioIdentity: async () => ({ title_de: 'Café bestellen', persona: 'barista', category: 'daily' }),
    resolvePracticeGrammar: async () => null,
    checkUserEntitlement: async () => ({ allowed: true, isSubscribed: true }),
    verifyMockGrant: async () => null,
    mockExamInstructionForPart: () => '',
    isTrialSessionConsumed: async () => false,
    consumeTrialQuota: async () => ({ allowed: true }),
    trialSessionKey: () => 'k',
    sanitizeFieldLabel: (value: unknown) => (typeof value === 'string' ? value.trim() : ''),
    cleanJson,
    callAiRouter: model.call,
    routerCounters: () => ({}),
    getProvider: () => 'test',
    getModel: () => 'test-model',
    validateGermanAgainstLevel: () => ({ ok: true }),
    levelConstraintLine: () => '',
    correctionBudgetFor: () => 1,
  };
}

const turnBody = (extra: Record<string, unknown> = {}) => ({
  scenario_id: 'cafe_order',
  user_message: 'Guten Tag!',
  cefr_level: 'A1',
  history: [],
  ...extra,
});

const cannedTurn = (replyAr: string) =>
  JSON.stringify({
    reply_de: 'Guten Tag! Möchten Sie einen Kaffee?',
    reply_ar: replyAr,
    evaluation: { is_correct: true, explanation_ar: '', positive_note_ar: '' },
    next_hint: { german: 'Ja, gerne.', translation_ar: replyAr },
  });

describe('/ai/turn ships the reply in the learner language', () => {
  it('keeps the Arabic turn identical', async () => {
    const model = modelStub(cannedTurn('نهارك سعيد! هل ترغب بقهوة؟'));
    const res = await handleChatTurnRoute(post('/ai/turn', turnBody()), {}, CORS, turnDeps(model));
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expect(body.reply_ar).toBe('نهارك سعيد! هل ترغب بقهوة؟');
    expect(model.prompts[0]).toContain('with an Arabic-speaking beginner');
    expect(model.prompts[0]).toContain('fix_reason_ar = one short, correct Arabic reason');
    expect(model.prompts[0]).toContain('Arabic gender for this persona');
  });

  it('asks English for English and ships it in reply_ar, with no Arabic in the prompt', async () => {
    const model = modelStub(cannedTurn('Good day! Would you like a coffee?'));
    const res = await handleChatTurnRoute(
      post('/ai/turn', turnBody({ native_lang: 'en' })),
      {},
      CORS,
      turnDeps(model),
    );
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expect(model.prompts[0]).toContain('with an English-speaking beginner');
    expect(model.prompts[0]).toContain('The English translation must read like natural English');
    expect(model.prompts[0]).toContain('fix_reason_ar = one short, correct English reason');
    expect(model.prompts[0]).toContain('hint_ar is its English meaning');
    expect(model.prompts[0]).not.toMatch(ARABIC);
    expect(body.reply_ar).toBe('Good day! Would you like a coffee?');
  });

  it('asks Indonesian for Indonesian and ships it in reply_ar', async () => {
    const model = modelStub(cannedTurn('Selamat siang! Mau kopi?'));
    const res = await handleChatTurnRoute(
      post('/ai/turn', turnBody({ native_lang: 'id' })),
      {},
      CORS,
      turnDeps(model),
    );
    const body = await res.json() as any;
    expect(model.prompts[0]).toContain('with an Indonesian-speaking beginner');
    expect(model.prompts[0]).toContain('The Indonesian translation must read like natural Indonesian');
    expect(model.prompts[0]).toContain('hint_ar is its Indonesian meaning');
    expect(model.prompts[0]).not.toMatch(ARABIC);
    expect(body.reply_ar).toBe('Selamat siang! Mau kopi?');
  });

  it('resolves an unknown or junk language to the shipped Arabic prompt', async () => {
    const model = modelStub(cannedTurn('نهارك سعيد!'));
    const res = await handleChatTurnRoute(
      post('/ai/turn', turnBody({ native_lang: 'fr' })),
      {},
      CORS,
      turnDeps(model),
    );
    expect(model.prompts[0]).toContain('with an Arabic-speaking beginner');
    expect((await res.json() as any).reply_ar).toBe('نهارك سعيد!');
  });
});

describe('the roleplay prose names match the turn-language table', () => {
  it('uses the same language names everywhere', async () => {
    const { TURN_NATIVE_LANGUAGES } = await import('../cloudflare-ai-chat.js');
    const { NATIVE_ROLEPLAY_PROSE } = await import('../cloudflare-roleplay.js');
    for (const code of ['en', 'id'] as const) {
      expect(NATIVE_ROLEPLAY_PROSE[code].language).toBe(TURN_NATIVE_LANGUAGES[code].adjective);
      expect(NATIVE_ROLEPLAY_PROSE[code].learner).toBe(`an ${TURN_NATIVE_LANGUAGES[code].coach} beginner`);
    }
  });
});

// ---------------------------------------------------------------------------
// /ai/ask and /ai/writing
// ---------------------------------------------------------------------------

function askDeps(model: ReturnType<typeof modelStub>) {
  return {
    authenticateAiRequest: async () => ({ account: { sub: 'asker' } }),
    hasUsableProvider: () => true,
    callAiRouter: model.call,
    cleanJson,
    json,
    checkGlobalRateLimit: async () => ({ allowed: true }),
    checkUserEntitlement: async () => ({ isSubscribed: false }),
    validLevels: new Set(['A0', 'A1', 'A2', 'B1', 'B2']),
  } as any;
}

const askAnswer = (explanation: string) =>
  JSON.stringify({
    in_scope: true,
    intent: 'grammar',
    explanation_ar: explanation,
    examples: [{ de: 'Ich trinke Kaffee.', ar: explanation }],
    practice: [{ type: 'translate', prompt_ar: explanation, answer_de: 'Ich trinke Kaffee.' }],
  });

describe('/ai/ask explains in the learner language', () => {
  it('keeps the shipped Arabic answer for an Arabic request', async () => {
    const model = modelStub(askAnswer('الفعل في الموضع الثاني.'));
    const res = await handleAskRoute(post('/ai/ask', { question: 'لماذا؟' }), {}, CORS, askDeps(model));
    expect(res.status).toBe(200);
    expect(model.prompts[0]).toContain('explains in Modern Standard Arabic');
    expect((await res.json() as any).answer.explanationAr).toBe('الفعل في الموضع الثاني.');
  });

  it('explains in English and ships it in the same fields', async () => {
    const model = modelStub(askAnswer('The verb goes in second position.'));
    const res = await handleAskRoute(
      post('/ai/ask', { question: 'Why is the verb second?', native_lang: 'en' }),
      {},
      CORS,
      askDeps(model),
    );
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expect(model.prompts[0]).toContain('explains in English');
    expect(model.prompts[0]).toContain('every VALUE in them must be English');
    expect(model.prompts[0]).not.toMatch(ARABIC);
    expect(body.answer.explanationAr).toBe('The verb goes in second position.');
  });

  it('refuses an Arabic explanation for an Indonesian request instead of showing it', async () => {
    const model = modelStub(askAnswer('Kata kerja berada di posisi kedua.'));
    const res = await handleAskRoute(
      post('/ai/ask', { question: 'Mengapa kata kerja di posisi kedua?', native_lang: 'id' }),
      {},
      CORS,
      askDeps(model),
    );
    const body = await res.json() as any;
    expect(model.prompts[0]).toContain('explains in Indonesian');
    expect(body.answer.explanationAr).toBe('Kata kerja berada di posisi kedua.');

    // The same answer with Arabic prose is unusable on an Indonesian screen.
    const arabic = modelStub(askAnswer('الفعل في الموضع الثاني.'));
    const rejected = await handleAskRoute(
      post('/ai/ask', { question: 'Mengapa?', native_lang: 'id' }),
      {},
      CORS,
      askDeps(arabic),
    );
    expect(rejected.status).toBe(502);
    expect((await rejected.json() as any).code).toBe('ASK_UNUSABLE');
  });
});

function writingDeps(model: ReturnType<typeof modelStub>) {
  return {
    authenticateAiRequest: async () => ({ account: { sub: 'writer' } }),
    hasUsableProvider: () => true,
    callAiRouter: model.call,
    cleanJson,
    json,
    validLevels: new Set(['A0', 'A1', 'A2', 'B1', 'B2']),
  } as any;
}

const writingBody = (extra: Record<string, unknown> = {}) => ({
  text: 'Ich möchte einen Termin am Montag bitte.',
  task_type: 'short_message',
  cefr_level: 'A1',
  scenario_title: 'Termin',
  target_phrases: [],
  ...extra,
});

const writingFeedback = (summary: string) =>
  JSON.stringify({
    scores: { task: 4, coherence: 3, grammar: 3, vocabulary: 4 },
    corrected_de: 'Ich möchte einen Termin am Montag.',
    summary_ar: summary,
    mistakes: [
      { original: 'ein Termin', corrected: 'einen Termin', rule_de: 'Akkusativ', explanation_ar: summary },
    ],
  });

describe('/ai/check-writing marks in the learner language', () => {
  it('keeps the shipped Arabic prompt and note', async () => {
    const model = modelStub(writingFeedback('المعنى واضح.'));
    const res = await handleWritingRoute(post('/ai/check-writing', writingBody()), {}, CORS, writingDeps(model));
    expect(res.status).toBe(200);
    expect(model.prompts[0]).toContain('from an Arabic-speaking learner');
    expect((await res.json() as any).feedback.summaryAr).toBe('المعنى واضح.');
  });

  it('asks English and drops an Arabic note on an English request', async () => {
    const model = modelStub(writingFeedback('Your meaning is clear; watch the accusative.'));
    const res = await handleWritingRoute(
      post('/ai/check-writing', writingBody({ native_lang: 'en' })),
      {},
      CORS,
      writingDeps(model),
    );
    const body = await res.json() as any;
    expect(model.prompts[0]).toContain('from an English-speaking learner');
    expect(model.prompts[0]).toContain('every VALUE in them must be English');
    expect(model.prompts[0]).not.toMatch(ARABIC);
    expect(body.feedback.summaryAr).toBe('Your meaning is clear; watch the accusative.');

    const arabic = modelStub(writingFeedback('المعنى واضح.'));
    const rejected = await handleWritingRoute(
      post('/ai/check-writing', writingBody({ native_lang: 'en' })),
      {},
      CORS,
      writingDeps(arabic),
    );
    expect((await rejected.json() as any).feedback.summaryAr).toBe('');
  });

  it('asks Indonesian for an Indonesian learner', async () => {
    const model = modelStub(writingFeedback('Maknanya jelas; perhatikan akusatif.'));
    const res = await handleWritingRoute(
      post('/ai/check-writing', writingBody({ native_lang: 'id' })),
      {},
      CORS,
      writingDeps(model),
    );
    expect(model.prompts[0]).toContain('from an Indonesian-speaking learner');
    expect((await res.json() as any).feedback.summaryAr).toBe('Maknanya jelas; perhatikan akusatif.');
  });
});
