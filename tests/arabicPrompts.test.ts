import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { handleAskRoute } from '../cloudflare-ask.js';
import {
  buildTurnSystemInstruction,
  handleLexemeRoute,
  handleTranslateRoute,
} from '../cloudflare-ai-chat.js';
import { handleHintsRoute } from '../cloudflare-hints.js';
import { buildRoleplaySystemInstruction } from '../cloudflare-roleplay.js';
import { planForScenario } from '../cloudflare-roleplay-plans.js';
import { handleWritingRoute } from '../cloudflare-writing.js';

/**
 * THE ARABIC PROMPTS ARE FROZEN.
 *
 * Arabic is the product's first language and every Arabic prompt below is what a
 * learner's app has already been sending — cached in KV for a week or a month,
 * evaluated against, and measured for token cost. When the prompts learned to
 * speak English and Indonesian (2026-11-25) the Arabic branch was kept as an
 * explicit first branch so it could not drift by accident. `ar` was an accident
 * waiting to happen: a shared template edit, a "cleanup" of duplicated rules, a
 * reword that looked harmless, and an existing learner's replies change with no
 * decision behind it.
 *
 * This file is the decision. Every Arabic prompt the worker can send is pinned
 * here, byte for byte, as a committed golden. If a test below fails, an Arabic
 * prompt changed. That may be a good idea — but it is a product decision, not a
 * refactor, and it has to be made on purpose by rewriting the golden:
 *
 *   UPDATE_GOLDEN=1 npx vitest run tests/arabicPrompts.test.ts
 *
 * then read the diff. A change that cannot be justified to an Arabic learner is
 * the change this test exists to stop.
 *
 * HOW THE PROMPTS ARE CAPTURED
 * The four routes are driven through their real handlers with `callAiRouter`
 * stubbed, so what is pinned is the prompt the route would actually send — not a
 * description of it, and not a copy that could drift from the handler. The two
 * pure builders (`/ai/turn` and the roleplay turn) are called directly, exactly
 * as `scripts/measure-turn-cost.mjs` does.
 */

const CORS = { 'Access-Control-Allow-Origin': '*' };
const GOLDEN_PATH = fileURLToPath(new URL('./fixtures/arabicPrompts.golden.json', import.meta.url));

type Golden = Record<string, string>;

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

function cleanJson(raw: unknown) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  const text = String(raw).replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** Records the exact prompt the route would send, and answers with a canned body. */
function modelStub(reply: string) {
  const prompts: string[] = [];
  return {
    prompts,
    last: () => prompts[prompts.length - 1],
    call: async (payload: any) => {
      const system = Array.isArray(payload?.systemInstruction?.parts)
        ? payload.systemInstruction.parts.map((part: any) => String(part?.text ?? '')).join('')
        : '';
      const user = String(payload?.contents?.[0]?.parts?.[0]?.text ?? '');
      prompts.push(system ? `${system}\n\n${user}` : user);
      return reply;
    },
  };
}

function cacheStub() {
  const store = new Map<string, unknown>();
  return {
    read: async (_env: unknown, ns: string, key: string) => store.get(`${ns}:${key}`) ?? null,
    write: async (_env: unknown, ns: string, key: string, value: unknown) => {
      store.set(`${ns}:${key}`, value);
    },
  };
}

const LEVELS = new Set(['A0', 'A1', 'A2', 'B1', 'B2']);

// ---------------------------------------------------------------------------
// The prompts, captured from the shipped code paths.
// ---------------------------------------------------------------------------

async function capturedPrompts(): Promise<Golden> {
  const golden: Golden = {};

  // --- /ai/turn: the fused one-call prompt -----------------------------------
  golden['turn:minimal'] = buildTurnSystemInstruction({
    level: 'A1',
    scenarioTitle: 'Café bestellen',
    scenarioId: 'cafe_order',
    persona: 'barista',
    scenarioCategory: 'daily',
    sarcasmLevel: 2,
    isFinalTurn: false,
    turnIndex: 1,
    levelConstraint: '',
    correctionBudget: 1,
  })
    .parts.map((part: { text: string }) => part.text)
    .join('');

  golden['turn:full'] = buildTurnSystemInstruction({
    level: 'B1',
    scenarioTitle: 'Termin bei der Ausländerbehörde',
    scenarioId: 'appointment_office',
    persona: 'Beamtin',
    scenarioCategory: 'official',
    sarcasmLevel: 4,
    isFinalTurn: true,
    turnIndex: 3,
    learnerAskedRepeat: true,
    vocabulary: [{ german: 'der Termin', translation_ar: 'الموعد' }],
    grammarReference: {
      id: 'g_akkusativ',
      title_ar: 'حالة النصب',
      rule_ar: 'بعد für يأتي الاسم في حالة النصب.',
      rule_de: 'Akkusativ nach für',
      example_de: 'Ich brauche einen Termin.',
    },
    memory: [{ rule: 'Akkusativ nach für', example: 'für ein Termin' }],
    levelConstraint: 'LEVEL CAPS for B1: at most 12 words.',
    correctionBudget: 2,
    mockExamInstruction: '',
  })
    .parts.map((part: { text: string }) => part.text)
    .join('');

  // --- the roleplay turn -----------------------------------------------------
  const plan = planForScenario('cafe_order');
  const objectives = Array.isArray(plan?.objectives) ? plan.objectives : [];
  golden['roleplay:fresh'] = buildRoleplaySystemInstruction({ plan, level: 'A1' });
  golden['roleplay:in-progress'] = buildRoleplaySystemInstruction({
    plan,
    level: 'A2',
    objectivesDone: objectives.slice(0, 1).map((objective: { id: string }) => objective.id),
  });

  // --- /ai/translate ---------------------------------------------------------
  {
    const model = modelStub(JSON.stringify({ translation_ar: 'نهارك سعيد' }));
    const cache = cacheStub();
    await handleTranslateRoute(post('/ai/translate', { text: 'Guten Tag' }), {}, CORS, {
      json,
      hasUsableProvider: () => true,
      authenticateAiRequest: async () => ({}),
      cleanJson,
      readAiCache: cache.read,
      writeAiCache: cache.write,
      validLevels: LEVELS,
      callAiRouter: model.call,
    } as any);
    golden['translate:short'] = model.last();
  }
  {
    const model = modelStub(JSON.stringify({ translation_ar: 'أريد موعداً يوم الاثنين.' }));
    const cache = cacheStub();
    await handleTranslateRoute(
      post('/ai/translate', { text: 'Ich möchte einen Termin am Montag um zehn Uhr.' }),
      {},
      CORS,
      {
        json,
        hasUsableProvider: () => true,
        authenticateAiRequest: async () => ({}),
        cleanJson,
        readAiCache: cache.read,
        writeAiCache: cache.write,
        validLevels: LEVELS,
        callAiRouter: model.call,
      } as any,
    );
    golden['translate:long'] = model.last();
  }

  // --- /ai/lexeme ------------------------------------------------------------
  {
    const model = modelStub(JSON.stringify({ ar: 'القهوة', pos: 'noun', level: 'A1', lemma: 'der Kaffee' }));
    const cache = cacheStub();
    await handleLexemeRoute(post('/ai/lexeme', { word: 'Kaffee' }), {}, CORS, {
      json,
      authenticateAiRequest: async () => ({}),
      readAiCache: cache.read,
      writeAiCache: cache.write,
      callAiRouter: model.call,
      cleanJson,
    } as any);
    golden['lexeme:word'] = model.last();
  }

  // --- /ai/hints -------------------------------------------------------------
  {
    const model = modelStub(
      JSON.stringify({
        hints: [{ german: 'Ja, gerne.', translation_ar: 'نعم، بكل سرور.', intent: 'agree' }],
      }),
    );
    const cache = cacheStub();
    await handleHintsRoute(
      post('/ai/hints', { last_ai_reply: 'Möchten Sie einen Kaffee?', cefr_level: 'A1', scenario_title: 'Café' }),
      {},
      CORS,
      {
        authenticateAiRequest: async () => ({}),
        boundedHistory: () => [],
        hasUsableProvider: () => true,
        readAiCache: cache.read,
        writeAiCache: cache.write,
        callAiRouter: model.call,
        cleanJson,
        json,
      } as any,
    );
    golden['hints:plain'] = model.last();
  }
  {
    const model = modelStub(
      JSON.stringify({
        hints: [{ german: 'Ja, gerne.', translation_ar: 'نعم، بكل سرور.', intent: 'agree' }],
      }),
    );
    const cache = cacheStub();
    const history = [
      { role: 'learner', text: 'Guten Tag.' },
      { role: 'katzu', text: 'Guten Tag! Möchten Sie einen Kaffee?' },
    ];
    await handleHintsRoute(
      post('/ai/hints', {
        last_ai_reply: 'Möchten Sie einen Kaffee?',
        cefr_level: 'A2',
        scenario_title: 'Café',
        history,
      }),
      {},
      CORS,
      {
        authenticateAiRequest: async () => ({}),
        boundedHistory: (rows: unknown) => (Array.isArray(rows) ? rows.slice(-4) : []),
        hasUsableProvider: () => true,
        readAiCache: cache.read,
        writeAiCache: cache.write,
        callAiRouter: model.call,
        cleanJson,
        json,
      } as any,
    );
    golden['hints:history'] = model.last();
  }

  // --- /ai/ask ---------------------------------------------------------------
  {
    const model = modelStub(
      JSON.stringify({
        in_scope: true,
        intent: 'grammar',
        explanation_ar: 'الفعل في الموضع الثاني.',
        examples: [{ de: 'Ich trinke Kaffee.', ar: 'أشرب القهوة.' }],
        practice: [{ type: 'translate', prompt_ar: 'أشرب القهوة.', answer_de: 'Ich trinke Kaffee.' }],
      }),
    );
    await handleAskRoute(
      post('/ai/ask', { question: 'لماذا الفعل في الموضع الثاني؟', cefr_level: 'A1' }),
      {},
      CORS,
      askDeps(model),
    );
    golden['ask:grammar'] = model.last();
  }
  {
    const model = modelStub(
      JSON.stringify({
        in_scope: true,
        intent: 'official',
        explanation_ar: 'الخطاب يطلب منك الرد خلال أسبوعين.',
        examples: [{ de: 'Sie haben zwei Wochen Zeit.', ar: 'لديك أسبوعان.' }],
        practice: [{ type: 'fill', prompt_ar: 'أكمل', prompt_de: 'Sie haben ___ Wochen Zeit.', answer_de: 'zwei' }],
      }),
    );
    await handleAskRoute(
      post('/ai/ask', { question: 'ماذا يعني Bescheid في هذا الخطاب الرسمي؟', cefr_level: 'B1' }),
      {},
      CORS,
      askDeps(model),
    );
    golden['ask:legal'] = model.last();
  }

  // --- /ai/check-writing -----------------------------------------------------
  {
    const model = modelStub(
      JSON.stringify({
        scores: { task: 4, coherence: 3, grammar: 2, vocabulary: 4 },
        corrected_de: 'Ich möchte einen Termin am Montag.',
        summary_ar: 'المعنى واضح.',
        mistakes: [
          { original: 'ein Termin', corrected: 'einen Termin', rule_de: 'Akkusativ', explanation_ar: 'حالة النصب.' },
        ],
      }),
    );
    await handleWritingRoute(
      post('/ai/check-writing', {
        text: 'Ich möchte einen Termin am Montag bitte.',
        task_type: 'short_message',
        cefr_level: 'A1',
        scenario_title: 'موعد في السفارة',
        target_phrases: ['Guten Tag', 'Ich brauche einen Termin'],
      }),
      {},
      CORS,
      writingDeps(model),
    );
    golden['writing:a1'] = model.last();
  }
  {
    const model = modelStub(
      JSON.stringify({
        scores: { task: 3, coherence: 3, grammar: 3, vocabulary: 3 },
        corrected_de: 'Sehr geehrte Damen und Herren, ich schreibe Ihnen wegen der Nebenkostenabrechnung.',
        summary_ar: 'النبرة مناسبة.',
        mistakes: [],
      }),
    );
    await handleWritingRoute(
      post('/ai/check-writing', {
        text: 'Sehr geehrte Damen und Herren, ich schreibe Ihnen wegen der Nebenkostenabrechnung und bitte um eine Korrektur.',
        task_type: 'complaint',
        cefr_level: 'B2',
        scenario_title: 'شكوى إلى المالك',
        target_phrases: [],
      }),
      {},
      CORS,
      writingDeps(model),
    );
    golden['writing:b2'] = model.last();
  }

  return golden;
}

function askDeps(model: ReturnType<typeof modelStub>) {
  return {
    authenticateAiRequest: async () => ({ account: { sub: 'asker' } }),
    hasUsableProvider: () => true,
    callAiRouter: model.call,
    cleanJson,
    json,
    checkGlobalRateLimit: async () => ({ allowed: true }),
    checkUserEntitlement: async () => ({ isSubscribed: false }),
    validLevels: LEVELS,
  } as any;
}

function writingDeps(model: ReturnType<typeof modelStub>) {
  return {
    authenticateAiRequest: async () => ({ account: { sub: 'writer' } }),
    hasUsableProvider: () => true,
    callAiRouter: model.call,
    cleanJson,
    json,
    validLevels: LEVELS,
  } as any;
}

// ---------------------------------------------------------------------------
// The gate.
// ---------------------------------------------------------------------------

function readGolden(): Golden | null {
  try {
    return JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as Golden;
  } catch {
    return null;
  }
}

describe('the Arabic prompts are pinned byte for byte', () => {
  it('matches the committed golden for every Arabic AI prompt', async () => {
    const actual = await capturedPrompts();

    if (process.env.UPDATE_GOLDEN === '1') {
      writeFileSync(GOLDEN_PATH, `${JSON.stringify(actual, null, 2)}\n`);
    }

    const golden = readGolden();
    expect(golden, `missing golden ${GOLDEN_PATH}; run UPDATE_GOLDEN=1 to create it`).not.toBeNull();

    // No entry may be silently dropped from either side: a removed prompt is a
    // prompt that is no longer frozen, which is the failure mode this file exists
    // for. Compare the key sets before the text so the message names the case.
    expect(Object.keys(actual).sort()).toEqual(Object.keys(golden as Golden).sort());

    const drifted: string[] = [];
    for (const [name, prompt] of Object.entries(actual)) {
      if ((golden as Golden)[name] !== prompt) drifted.push(name);
    }
    expect(
      drifted,
      `Arabic prompt text changed for: ${drifted.join(', ')}. If that was intended, update the golden (UPDATE_GOLDEN=1) and read the diff.`,
    ).toEqual([]);
  });

  it('sends every pinned prompt with no English or Indonesian prose in it', async () => {
    const golden = readGolden() as Golden;
    // The Arabic branch must never have acquired a language marker for another
    // learner's language — that is exactly what a shared template would do.
    for (const [name, prompt] of Object.entries(golden)) {
      expect(prompt, name).not.toContain('English-speaking');
      expect(prompt, name).not.toContain('Indonesian-speaking');
      expect(prompt, name).not.toContain('must be English');
      expect(prompt, name).not.toContain('must be Indonesian');
    }
  });
});
