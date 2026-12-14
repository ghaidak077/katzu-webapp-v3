import { db } from '../db/katzuDb';
import { WORKER_BASE_URL } from './workerUrl';
import { adoptRemoteReviewItems, loadReviewItems } from '@/lib/srs/store';
import { currentSource, currentAffiliateRef } from '@/lib/attribution/source';
import { currentLanguagePair } from '@/lib/i18n/languagePreference';
import { adoptDailyAuthority, buildDailyPayload, clearDailyEvents, readDailyEventQueue } from '@/lib/progress/dailyAuthority';
import type { DailyAuthority, DailyPayload } from '@/lib/progress/dailyAuthority';
import { logError, logEvent, logNetwork } from '../utils/diagnostics';
import { recordAiCall } from '@/lib/ai/aiCallMeter';
import { lookupLexeme, type LexemeLookupResult } from './lexemeLookup';
import { mapTurnAiResponse } from './aiTurnResponse';
import type {
  ScenarioEntity,
  StarterPhraseEntity,
  VocabularyEntity,
  GrammarEntity,
  TurnAiResponse,
  ContextualHint,
  CEFRLevel,
  ReviewItemEntity,
  WritingFeedback,
  WritingTaskType,
  AskAnswer,
} from '@/types/models';

const AI_REQUEST_TIMEOUT_MS = 30000;
/** A translation is one short sentence; nobody is waiting three minutes for it. */
const TRANSLATE_TIMEOUT_MS = 12000;
/**
 * Recognition is a round trip with audio attached: a 20-second recording is a
 * couple of seconds of work, so this is a ceiling rather than an expectation.
 */
const TRANSCRIBE_TIMEOUT_MS = 25000;

/**
 * Normalizes raw browser network failures (TypeError: Failed to fetch, CORS
 * rejection, DNS failure, aborted by user agent) into typed Arabic errors
 * instead of leaking English browser messages into the chat UI.
 */
function normalizeNetworkError(error: unknown, endpoint: string): Error {
  if (error instanceof DOMException && error.name === 'AbortError') {
    const timeoutError: any = new Error('انتهت مهلة الاتصال بالخادم. تحقق من الإنترنت وحاول مجدداً.');
    timeoutError.code = 'REQUEST_TIMEOUT';
    timeoutError.status = 408;
    return timeoutError;
  }
  if (!WORKER_BASE_URL) {
    const configError: any = new Error('تعذر الاتصال بالخادم: رابط الخادم غير مضبوط في هذا الإصدار. أضف VITE_WORKER_URL في إعدادات النشر.');
    configError.code = 'WORKER_URL_MISSING';
    configError.status = 0;
    logError(endpoint, 'VITE_WORKER_URL is not configured in this build');
    return configError;
  }
  const networkError: any = new Error('تعذر الوصول إلى الخادم. تحقق من اتصالك بالإنترنت وحاول مجدداً.');
  networkError.code = 'NETWORK_ERROR';
  networkError.status = 0;
  logNetwork(endpoint, `Network failure: ${error instanceof Error ? error.message : String(error)}`);
  return networkError;
}

async function fetchWithTimeout(input: RequestInfo | URL, init: RequestInit = {}, timeoutMs = AI_REQUEST_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timeout = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: init.signal || controller.signal });
  } catch (error) {
    const urlStr = typeof input === 'string' ? input : String(input);
    let tag = urlStr;
    try {
      tag = new URL(urlStr, window.location.href).pathname;
    } catch { /* keep raw string as tag */ }
    throw normalizeNetworkError(error, tag);
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

export interface ProgressPayload {
  id_token?: string;
  stats: Record<string, any>;
  trainings: any[];
  saved_word_ids: number[];
  mistakes: any[];
  session_summaries: any[];
  /** Server-authoritative daily events (V29). Old servers ignore the extra field. */
  daily?: DailyPayload;
}

const updatedAt = (value: any): number => typeof value === 'number' ? value : -Infinity;

function mergeLatest<T extends Record<string, any>>(local: T | undefined, remote: T | undefined): T | undefined {
  if (!local) return remote;
  if (!remote) return local;
  return updatedAt(remote.updated_at ?? remote.updatedAt) >= updatedAt(local.updated_at ?? local.updatedAt)
    ? { ...local, ...remote }
    : { ...remote, ...local };
}

function mergeRecords<T extends Record<string, any>>(
  local: T[] = [],
  remote: T[] = [],
  key: (record: T) => string | number | undefined,
  merge: (a: T, b: T) => T = (a, b) => mergeLatest(a, b) as T,
): T[] {
  const records = new Map<string | number, T>();
  [...local, ...remote].forEach((record) => {
    const id = key(record);
    if (id == null) return;
    const existing = records.get(id);
    records.set(id, existing ? merge(existing, record) : record);
  });
  return [...records.values()];
}

/** Deterministic client-side merge used both before upload and after restore. */
export function mergeProgressPayloads(local: ProgressPayload, remote: ProgressPayload): ProgressPayload {
  const mistakes = mergeRecords(local.mistakes, remote.mistakes, (m) => m.sync_id ?? m.syncId ?? m.id, (a, b) => {
    const latest = mergeLatest(a, b) || a;
    return {
      ...latest,
      id: a.id ?? b.id,
      is_mastered: !!a.is_mastered || !!a.isMastered || !!b.is_mastered || !!b.isMastered,
    };
  });
  return {
    stats: mergeLatest(local.stats, remote.stats) || {},
    trainings: mergeRecords(local.trainings, remote.trainings, (t) => t.scenario_id ?? t.scenarioId),
    saved_word_ids: [...new Set([...(local.saved_word_ids || []), ...(remote.saved_word_ids || [])])],
    mistakes,
    session_summaries: mergeRecords(
      local.session_summaries,
      remote.session_summaries,
      (s) => s.id,
    ),
  };
}

export function mapRedemptionReasonToArabic(reason?: string): string {
  switch (reason) {
    case 'missing_id_token':
      return 'يرجى تسجيل الدخول بحسابك أولاً لربط كود التفعيل به.';
    case 'invalid_id_token':
      return 'جلسة تسجيل الدخول غير صالحة، يرجى إعادة تسجيل الدخول والمحاولة ثانية.';
    case 'malformed':
      return 'صيغة كود التفعيل غير صحيحة. مثال: DE-1M-A1B2C3D4-E5F6G7H8';
    case 'invalid_signature':
      return 'كود التفعيل غير صالح، يرجى التأكد من كتابة الكود بشكل دقيق.';
    case 'already_redeemed':
      return 'تم تفعيل هذا الكود مسبقاً، ولا يمكن استخدامه مرة أخرى.';
    default:
      return 'كود التفعيل غير صالح أو حدث خطأ أثناء التفعيل.';
  }
}

/**
 * One part of the mock, exactly as the server sends it.
 *
 * The Arabic is what the learner reads; `seconds` is the time budget the app
 * counts down against. There is deliberately no score, no threshold and no
 * exam-body name in this shape.
 */
export interface MockExamPart {
  id: string;
  index: number;
  seconds: number;
  titleAr: string;
  titleDe: string;
  briefAr: string;
  briefDe: string;
  openerDe: string;
  openerAr: string;
}

export interface MockExamBrief {
  level: string;
  noticeAr: string;
  unproven: boolean;
  topic: { id: string; titleDe: string; titleAr: string; cardDe: string; cardAr: string };
  parts: MockExamPart[];
}

/** The server's answer to "may I run a mock, and what may I show afterwards?". */
export interface MockStartResponse {
  allowed: boolean;
  /** `free` | `credit` | `subscription` — what this mock cost, decided server-side. */
  source?: 'free' | 'credit' | 'subscription';
  code?: string;
  reason?: string;
  message?: string;
  freeUsed?: number;
  creditsRemaining?: number;
  /** The signed token the turn route verifies. Present only when allowed. */
  grant?: string;
  grantExpiresAt?: number;
  debrief?: { fullDebrief?: boolean; repeatMock?: boolean; correctionsVisible?: number };
  brief?: MockExamBrief;
}

export class WorkerClient {
  private baseUrl: string;

  private async isCurrentSession(token: string): Promise<boolean> {
    const user = await db.users.get('current_user');
    return Boolean(token && user?.sessionToken === token);
  }

  private async queueOwner(): Promise<string | undefined> {
    const user = await db.users.get('current_user');
    return user?.accountId || (user?.email ? `email:${user.email.trim().toLowerCase()}` : undefined);
  }

  constructor(baseUrl: string = WORKER_BASE_URL) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        const token = db.users.get('current_user').then((user) => user?.sessionToken || '');
        token.then((value) => { if (value) void this.flushPendingSync(value); });
      });
    }
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  /** One consistent authenticated-call helper: session token in the Authorization
   * header ONLY — the request body never carries credentials (Phase 1.1b). */
  async authedFetch(path: string, body: Record<string, unknown>, opts: { explicitToken?: string } = {}): Promise<Response> {
    const token = await this.getEffectiveAuthToken(opts.explicitToken);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = 'Bearer ' + token;
    return fetchWithTimeout(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  // --- Auth Session Exchange (/auth/session) ---

  async exchangeGoogleToken(idToken: string): Promise<{ session_token: string; expires_in: number } | null> {
    if (!idToken) return null;
    try {
      // The channel tag rides along so the account records where it came from.
      // It is a short slug the owner chose (`[a-z0-9_-]{1,32}`), never identity:
      // the Worker sanitises it again before it writes anything.
      //
      // The affiliate code rides along too, read from the 30-day cookie the site
      // sets on `.katzuai.com`. The Worker validates it against the partner list
      // and ignores an unknown one, so a stale cookie cannot invent a commission.
      const ref = currentAffiliateRef();
      const res = await fetchWithTimeout(`${this.baseUrl}/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id_token: idToken,
          source: currentSource(),
          ...(ref ? { ref } : {}),
        }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data && typeof data.session_token === 'string') {
          return {
            session_token: data.session_token,
            expires_in: data.expires_in || 30 * 86400,
          };
        }
      }
    } catch (e) {
      console.warn('Google token exchange failed:', e);
    }
    return null;
  }

  /**
   * Resolves the credential for an authenticated call. Security contract (Phase 1.1b):
   * - Session tokens are the ONLY stored credential (never raw Google ID tokens).
   * - One consistent transport: Authorization Bearer header only.
   * - No raw-token fallback: a missing/expired session means re-authentication
   *   (sign-in re-runs the Google flow and re-exchanges). Returns '' when signed out.
   */
  async getEffectiveAuthToken(explicitToken?: string): Promise<string> {
    if (explicitToken && explicitToken.trim()) {
      // Only session tokens may be injected explicitly; raw ID tokens are refused.
      const t = explicitToken.trim();
      return t.startsWith('sess_') ? t : '';
    }
    let currentUser;
    try {
      currentUser = await db.users.get('current_user');
    } catch {
      currentUser = undefined;
    }
    return currentUser?.sessionToken || '';
  }

  // --- Curriculum Content Sync ---

  /** No worker origin configured (e.g. a local dev build): every server URL
   * would resolve against the page origin, returning HTML that fails JSON
   * parsing. Go straight to the offline cache — the cache IS the content in
   * this configuration — instead of a doomed fetch per table on every load. */
  private hasServer(): boolean {
    return this.baseUrl !== '';
  }

  async fetchScenarios(): Promise<ScenarioEntity[]> {
    if (!this.hasServer()) return db.scenarios.toArray();
    try {
      const res = await fetch(`${this.baseUrl}/scenarios`);
      if (res.ok) {
        const scenarios: ScenarioEntity[] = await res.json();
        if (Array.isArray(scenarios) && scenarios.length > 0) {
          await db.scenarios.bulkPut(scenarios);
          return scenarios;
        }
      }
    } catch (e) {
      console.warn('Worker scenarios fetch failed, using offline cache:', e);
    }
    return db.scenarios.toArray();
  }

  async fetchScenarioDetail(id: string): Promise<{ scenario: ScenarioEntity | null; starterPhrases: StarterPhraseEntity[] }> {
    if (!this.hasServer()) {
      const cachedScenario = await db.scenarios.get(id);
      const cachedPhrases = await db.starter_phrases.where('scenario_id').equals(id).sortBy('sort_order');
      return { scenario: cachedScenario || null, starterPhrases: cachedPhrases };
    }
    try {
      const res = await fetch(`${this.baseUrl}/scenarios/${encodeURIComponent(id)}`);
      if (res.ok) {
        const data = await res.json();
        if (data && data.id) {
          const starterPhrases: StarterPhraseEntity[] = Array.isArray(data.starter_phrases)
            ? data.starter_phrases
            : [];

          const scenarioObj: ScenarioEntity = {
            id: data.id,
            title_de: data.title_de || '',
            title_ar: data.title_ar || '',
            ai_persona: data.ai_persona || '',
            category: data.category || '',
            icon: data.icon || 'message-square',
            initial_message_a0: typeof data.initial_message_a0 === 'string' ? data.initial_message_a0 : undefined,
            sequence_order: typeof data.sequence_order === 'number' ? data.sequence_order : undefined,
            initial_message_a1: data.initial_message_a1 || '',
            initial_message_a2: data.initial_message_a2 || '',
            initial_message_b1: data.initial_message_b1 || '',
            initial_message_b2: data.initial_message_b2 || '',
            // Optional by design: an older row (or a deployment before the banner
            // migration) simply has no artwork and keeps the placeholder.
            banner_url: typeof data.banner_url === 'string' && data.banner_url.trim() ? data.banner_url : undefined,
          };

          await db.scenarios.put(scenarioObj);
          if (starterPhrases.length > 0) {
            await db.starter_phrases.bulkPut(starterPhrases);
          }

          return { scenario: scenarioObj, starterPhrases };
        }
      }
    } catch (e) {
      console.warn(`Scenario ${id} fetch failed, using offline cache:`, e);
    }

    const cachedScenario = await db.scenarios.get(id);
    const cachedPhrases = await db.starter_phrases.where('scenario_id').equals(id).sortBy('sort_order');
    return { scenario: cachedScenario || null, starterPhrases: cachedPhrases };
  }

  async fetchVocabulary(level?: CEFRLevel, topic?: string): Promise<VocabularyEntity[]> {
    if (!this.hasServer()) {
      // Fall through to the cache path at the bottom of this method.
    } else
    try {
      const url = new URL(`${this.baseUrl}/vocabulary`);
      if (level) url.searchParams.set('level', level);
      if (topic) url.searchParams.set('topic', topic);

      const res = await fetch(url.toString());
      if (res.ok) {
        const vocab: VocabularyEntity[] = await res.json();
        if (Array.isArray(vocab) && vocab.length > 0) {
          await db.vocabulary.bulkPut(vocab);
          return vocab;
        }
      }
    } catch (e) {
      console.warn('Worker vocabulary fetch failed, using offline cache:', e);
    }

    if (level && topic) {
      return db.vocabulary.filter((v) => v.level === level && v.topic === topic).toArray();
    } else if (level) {
      return db.vocabulary.where('level').equals(level).toArray();
    } else if (topic) {
      return db.vocabulary.where('topic').equals(topic).toArray();
    }
    return db.vocabulary.toArray();
  }

  async fetchGrammar(level?: CEFRLevel): Promise<GrammarEntity[]> {
    if (!this.hasServer()) {
      // Fall through to the cache path at the bottom of this method.
    } else
    try {
      const url = level ? `${this.baseUrl}/grammar?level=${encodeURIComponent(level)}` : `${this.baseUrl}/grammar`;
      const res = await fetch(url);
      if (res.ok) {
        const grammar: GrammarEntity[] = await res.json();
        if (Array.isArray(grammar) && grammar.length > 0) {
          await db.grammar.bulkPut(grammar);
          return grammar;
        }
      }
    } catch (e) {
      console.warn('Worker grammar fetch failed, using offline cache:', e);
    }
    if (level) {
      return db.grammar.filter((g) => g.level === level).toArray();
    }
    return db.grammar.toArray();
  }

  // --- AI Conversation Turn Loop (Unified with cloudflare-unified-worker.js) ---

  /** Clears the stored session token so the next auth resolution re-exchanges. */
  private async invalidateSession(): Promise<void> {
    try {
      await db.users.update('current_user', { sessionToken: undefined });
      logEvent('auth', 'Stale session token invalidated — will re-exchange on next call');
    } catch {
      /* user row may not exist yet; nothing to invalidate */
    }
  }

  async sendTurn(params: {
    scenarioId: string;
    scenarioTitle: string;
    persona?: string;
    userMessage: string;
    history: Array<{ sender?: string; role?: string; text: string }>;
    cefrLevel: CEFRLevel;
    sarcasmLevel?: string;
    isFinalTurn?: boolean;
    mode?: 'roleplay' | 'extended';
    /** 0-based index of this turn within the episode (rotates the persona's live-conversation behaviour). */
    turnIndex?: number;
    idToken?: string;
    sessionId?: string;
    learnerMemory?: Array<{ rule: string; example?: string }>;
    vocabularyContext?: string[];
    grammarId?: string;
    /**
     * The objective ids this learner has already finished, as the header counts
     * them. The worker merges them with the plan and decides progress; a made-up
     * id is dropped, so this can never invent finished work.
     */
    objectivesDone?: string[];
    /**
     * One roleplay turn is short; waiting 30 s would leave the learner staring
     * at a frozen bubble. The caller supplies a ceiling.
     */
    timeoutMs?: number;
    /**
     * The B1 mock: the grant minted by `/mock/start`, the part index and the
     * learner's topic id. All three are optional and all three are ignored by the
     * worker unless the grant verifies for this account — an ordinary
     * conversation is unaffected by their absence.
     */
    mockGrant?: string;
    mockPart?: number;
    mockTopic?: string;
  }): Promise<TurnAiResponse> {
    try {
      return await this.sendTurnOnce(params);
    } catch (e: any) {
      // Security (Phase 1.1b): no raw-token fallback exists, so a 401 cannot be
      // silently recovered by re-exchanging. The stale session is invalidated and
      // the learner is asked to re-sign-in — honest failure over fake recovery.
      if (e?.code === 'UNAUTHENTICATED') {
        logError('ai/turn', '401 received — session invalid/absent; requiring re-authentication');
        await this.invalidateSession();
        const err: any = new Error('انتهت جلسة الدخول. يرجى تسجيل الدخول مرة أخرى للمتابعة.');
        err.code = 'UNAUTHENTICATED';
        err.status = 401;
        throw err;
      }
      throw e;
    }
  }

  private async sendTurnOnce(params: {
    scenarioId: string;
    scenarioTitle: string;
    persona?: string;
    userMessage: string;
    history: Array<{ sender?: string; role?: string; text: string }>;
    cefrLevel: CEFRLevel;
    sarcasmLevel?: string;
    isFinalTurn?: boolean;
    mode?: 'roleplay' | 'extended';
    /** 0-based index of this turn within the episode (rotates the persona's live-conversation behaviour). */
    turnIndex?: number;
    idToken?: string;
    sessionId?: string;
    learnerMemory?: Array<{ rule: string; example?: string }>;
    vocabularyContext?: string[];
    grammarId?: string;
    objectivesDone?: string[];
    timeoutMs?: number;
    mockGrant?: string;
    mockPart?: number;
    mockTopic?: string;
  }): Promise<TurnAiResponse> {
    // Resolve credential early so a signed-out user fails fast (header-only transport;
    // the body never carries tokens).
    const token = await this.getEffectiveAuthToken(params.idToken);

    // Map history to worker's expected { role: 'user' | 'model', text: string }.
    // Not sliced here: the worker owns the window (it also has to drop the
    // duplicate of the message being answered), and two independent slices meant
    // the client could trim away turns the worker's own window was relying on.
    const formattedHistory = (params.history || []).map((h) => ({
      role: (h.sender?.toLowerCase() === 'user' || h.role === 'user') ? 'user' : 'model',
      text: h.text || '',
    }));

    const sessionId = params.sessionId || `sess_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

    const payload: Record<string, any> = {
      scenario_id: params.scenarioId,
      scenario_title: params.scenarioTitle,
      persona: params.persona || 'friendly conversational partner and native German teacher',
      cefr_level: params.cefrLevel || 'A1',
      user_message: params.userMessage,
      history: formattedHistory,
      mode: params.mode || 'roleplay',
      session_id: sessionId,
      is_final_turn: !!params.isFinalTurn,
      sarcasm_level: params.sarcasmLevel || 'SASSY',
      // Missing/undefined is simply turn 0 — the worker bounds it, the prompt uses it.
      turn_index: Math.max(0, Math.floor(Number(params.turnIndex) || 0)),
      // The pair the learner chose. Read here, at send time, so no screen can
      // go stale: the server uses `native_lang` for the words it says TO the
      // learner (translation, correction, hint gloss) and `target_lang` for the
      // language being practised. Both are validated server-side; an unknown
      // value falls back to the Arabic/German pair the app shipped with.
      native_lang: currentLanguagePair().uiLanguage,
      target_lang: currentLanguagePair().targetLanguage,
    };
    if (params.learnerMemory && params.learnerMemory.length > 0) {
      payload.learner_memory = params.learnerMemory;
    }
    if (params.vocabularyContext && params.vocabularyContext.length > 0) {
      payload.vocabulary_context = params.vocabularyContext
        .slice(0, 12)
        .filter((word) => typeof word === 'string')
        .map((word) => word.slice(0, 80));
    }
    if (params.grammarId && /^[a-z0-9_]{1,80}$/i.test(params.grammarId)) {
      payload.grammar_id = params.grammarId;
    }
    if (params.objectivesDone && params.objectivesDone.length > 0) {
      // The worker re-validates every id against the scenario plan.
      payload.objectives_done = params.objectivesDone
        .slice(0, 12)
        .filter((id) => typeof id === 'string' && /^[a-z0-9_]{1,60}$/i.test(id));
    }
    if (params.mockGrant && Number.isInteger(params.mockPart)) {
      payload.mock_grant = params.mockGrant;
      payload.mock_part = params.mockPart;
      // The topic the learner is looking at. The worker resolves it against its
      // own topic list, so an invalid value is ignored rather than trusted.
      if (params.mockTopic && /^[a-z0-9_]{1,40}$/i.test(params.mockTopic)) {
        payload.mock_topic = params.mockTopic;
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (token) {
      headers['Authorization'] = 'Bearer ' + token;
    }

    logNetwork('ai/turn', `POST ${this.baseUrl}/ai/turn (${formattedHistory.length} history msgs, final=${!!params.isFinalTurn})`);
    recordAiCall('turn');
    const res = await fetchWithTimeout(
      `${this.baseUrl}/ai/turn`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      },
      params.timeoutMs,
    );

    logNetwork('ai/turn', `HTTP ${res.status}`);

    if (res.status === 401) {
      const data = await res.json().catch(() => ({}));
      const error: any = new Error('انتهت جلسة الدخول. يرجى تسجيل الدخول مرة أخرى للمتابعة.');
      error.code = 'UNAUTHENTICATED';
      error.status = 401;
      throw error;
    }

    if (res.status === 402 || res.status === 403) {
      const data = await res.json().catch(() => ({}));
      const error: any = new Error('هذه الميزة تتطلب اشتراك Katzu Pro نشط.');
      error.code = data.code || 'PAYWALL_REQUIRED';
      error.status = res.status;
      throw error;
    }

    if (res.status === 429) {
      const data = await res.json().catch(() => ({}));
      const error: any = new Error('تم تجاوز الحد الأقصى للطلبات مؤقتاً. جرّب بعد دقيقة — نصّك محفوظ.');
      error.code = 'RATE_LIMIT_EXCEEDED';
      error.status = 429;
      throw error;
    }

    if (res.status === 503) {
      const data = await res.json().catch(() => ({}));
      const error: any = new Error('خدمة المحادثة غير متاحة مؤقتاً. يرجى المحاولة لاحقاً — نصّك محفوظ.');
      error.code = data.code || 'SERVICE_UNAVAILABLE';
      error.status = 503;
      throw error;
    }

    if (!res.ok) {
      // Every non-OK status carries a JSON error body from the worker with an
      // Arabic user-facing message — read it ONCE and surface it verbatim so
      // the error card shows the real cause, never a raw English status line.
      const data = await res.json().catch(() => ({} as any));
      const friendlyByStatus: Record<number, string> = {
        400: 'تعذر فهم بيانات المحادثة. راجع جملتك وحاول مرة أخرى.',
        408: 'انتهت مهلة الاتصال بالخادم. جملتك محفوظة — أعد الإرسال عندما يعود الاتصال.',
        500: 'حدث خطأ غير متوقع في الخادم. جملتك محفوظة — حاول مرة أخرى.',
        502: 'تعذر توليد رد الذكاء الاصطناعي حالياً. جملتك محفوظة — حاول إعادة الإرسال بعد لحظات.',
        504: 'استغرق توليد الرد وقتاً طويلاً جداً. جملتك محفوظة — حاول إعادة الإرسال.',
      };
      const error: any = new Error(
        friendlyByStatus[res.status] || 'تعذر إكمال المحادثة الآن. جملتك محفوظة — حاول مرة أخرى لاحقاً.',
      );
      error.status = res.status;
      error.code = data?.code || 'AI_TURN_HTTP_ERROR';
      if (data?.detail) error.detail = data.detail;
      logError('ai/turn', `AI turn failure HTTP ${res.status} code=${error.code}${error.detail ? ` detail=${error.detail}` : ''}`);
      throw error;
    }

    if (res.ok) {
      return mapTurnAiResponse(await res.json(), params.cefrLevel);
    }

    // Unreachable in practice: every non-OK status is handled above; this
    // satisfies the return-type contract for unexpected response shapes.
    const unexpected: any = new Error(`Server returned unexpected status ${res.status}`);
    unexpected.status = res.status;
    unexpected.code = 'AI_TURN_HTTP_ERROR';
    throw unexpected;
  }

  // --- Dynamic Hints via /ai/hints ---

  async fetchHints(params: {
    scenarioTitle: string;
    cefrLevel: CEFRLevel;
    lastAiReply: string;
    history?: Array<{ sender?: string; role?: string; text: string }>;
    idToken?: string;
  }): Promise<ContextualHint[]> {
    try {
      const token = await this.getEffectiveAuthToken(params.idToken);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) {
        headers['Authorization'] = 'Bearer ' + token;
      }

      const bodyPayload: Record<string, any> = {
        scenario_title: params.scenarioTitle,
        cefr_level: params.cefrLevel,
        last_ai_reply: params.lastAiReply,
        // The glosses under each hint come back in the learner's own language.
        native_lang: currentLanguagePair().uiLanguage,
        history: (params.history || []).slice(-4).map((h) => ({
          role: (h.sender?.toLowerCase() === 'user' || h.role === 'user') ? 'user' : 'model',
          text: h.text || '',
        })),
        mode: 'hints',
      };

      recordAiCall('hints');
      const res = await fetchWithTimeout(`${this.baseUrl}/ai/hints`, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyPayload),
      });

      logNetwork('ai/hints', `HTTP ${res.status}`);

      if (res.status === 402 || res.status === 403) {
        const data = await res.json().catch(() => ({}));
        const err: any = new Error(data.message || 'Subscription required for hints');
        err.code = 'PAYWALL_REQUIRED';
        throw err;
      }

      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.hints) && data.hints.length > 0) {
          // 2-4 distinct moves per request; the worker already filtered
          // duplicates, this just normalizes the shape the UI renders.
          return data.hints.map((h: any) => ({
            german: h.german || '',
            arabic: h.translation_ar || h.arabic || '',
            intent: h.intent || undefined,
          }));
        }
        // V31: an over-quota answer is HTTP 200 with an empty list plus a code,
        // because the learner must still get the starter-phrase floor. The floor
        // is a good fallback — but returning it SILENTLY made the 💡 button look
        // alive forever while always returning the same generic chips. The code
        // travels with the answer so the caller can say so once.
        if (data.code === 'HINTS_QUOTA_EXCEEDED') {
          const exhausted: any = new Error('hint quota exhausted');
          exhausted.code = 'HINTS_QUOTA_EXCEEDED';
          throw exhausted;
        }
        logEvent('ai/hints', '200 OK but empty hints array — will use starter phrases');
      }
    } catch (e: any) {
      if (e?.code === 'PAYWALL_REQUIRED') {
        throw e;
      }
      if (e?.code === 'HINTS_QUOTA_EXCEEDED') {
        // Not an error to shout about: the floor below still works. Carried as a
        // coded result rather than a rejection so the conversation never shows a
        // failure card for something the learner can still use.
        const err: any = new Error('hint quota exhausted');
        err.code = 'HINTS_QUOTA_EXCEEDED';
        throw err;
      }
      logError('ai/hints', `Hints fetch failed: ${e?.code || 'NETWORK'} ${e?.status || ''}`);
      console.warn('Hints fetch failed:', e);
    }

    return [];
  }

  /**
   * V31: the same request, but reporting WHY it came back empty.
   *
   * `fetchHints` collapses every non-paywall outcome into `[]`, which is right
   * for the suggestions themselves and wrong for the truth about them: a learner
   * who has spent today's hint budget and a learner on a dead network deserve
   * different words. `quotaExceeded` separates them without changing the
   * existing array-returning contract the rest of the app depends on.
   */
  async fetchHintsWithStatus(params: {
    scenarioTitle: string;
    cefrLevel: CEFRLevel;
    lastAiReply: string;
    history?: Array<{ sender?: string; role?: string; text: string }>;
    idToken?: string;
  }): Promise<{ hints: ContextualHint[]; quotaExceeded: boolean }> {
    try {
      const hints = await this.fetchHints(params);
      return { hints, quotaExceeded: false };
    } catch (e: any) {
      if (e?.code === 'HINTS_QUOTA_EXCEEDED') return { hints: [], quotaExceeded: true };
      if (e?.code === 'PAYWALL_REQUIRED') throw e;
      return { hints: [], quotaExceeded: false };
    }
  }

  // --- Edge-Cached Translation via /ai/translate ---

  async translateText(text: string, idToken?: string): Promise<string> {
    const trimmed = text.trim();
    if (!trimmed) return '';

    try {
      const token = await this.getEffectiveAuthToken(idToken);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) {
        headers['Authorization'] = 'Bearer ' + token;
      }
      recordAiCall('translate');
      const res = await fetchWithTimeout(
        `${this.baseUrl}/ai/translate`,
        {
          method: 'POST',
          headers,
          // The translation is for THIS learner's language, not the shipped Arabic.
          body: JSON.stringify({ text: trimmed, native_lang: currentLanguagePair().uiLanguage }),
        },
        TRANSLATE_TIMEOUT_MS,
      );

      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        return data.translation_ar || '';
      }
      logNetwork('ai/translate', `HTTP ${res.status}`);
    } catch (e) {
      console.warn('Translate fetch failed:', e);
    }
    return '';
  }

  /**
   * Translation for text that has no AI behind it — the scenario opener, whose
   * Arabic is fetched on its own at mount and can race the session-token exchange.
   *
   * Each attempt re-resolves the credential, so a retry is exactly what covers
   * the race: the first call can leave before the session token is in the store
   * and be answered 401, and the retry a moment later carries it. The delays
   * widen (fast enough to feel immediate, long enough to outlast a cold start);
   * a real failure still returns '', so the caller can say "translation
   * unavailable" with a retry instead of showing a wrong translation.
   */
  async translateTextReliable(
    text: string,
    { delays = [500, 1500] }: { delays?: number[] } = {},
  ): Promise<string> {
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      const translation = await this.translateText(text);
      if (translation) return translation;
      if (attempt < delays.length) {
        await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      }
    }
    return '';
  }

  // --- Verification & Paid Promo Code Redemption (/verify) ---

  async verifyCode(
    code: string,
    idToken?: string
  ): Promise<{
    success: boolean;
    valid?: boolean;
    months?: number;
    expiresAt?: string;
    email?: string;
    reason?: string;
    error?: string;
  }> {
    const cleanCode = code.trim().toUpperCase();
    if (!cleanCode) {
      return { success: false, error: 'يرجى إدخال كود التفعيل.' };
    }
    const token = await this.getEffectiveAuthToken(idToken);
    if (!token) {
      return {
        success: false,
        reason: 'missing_id_token',
        error: mapRedemptionReasonToArabic('missing_id_token'),
      };
    }

    try {
      const res = await fetch(`${this.baseUrl}/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({
          code: cleanCode,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (res.ok && data.valid === true) {
        return {
          success: true,
          valid: true,
          months: data.months,
          expiresAt: data.expiresAt,
          email: data.email,
        };
      }

      const reason = data.reason || (res.status === 401 ? 'invalid_id_token' : 'invalid_code');
      return {
        success: false,
        valid: false,
        reason,
        error: mapRedemptionReasonToArabic(reason),
      };
    } catch (e) {
      return { success: false, error: 'تعذر الاتصال بالخادم، تحقق من اتصالك بالإنترنت.' };
    }
  }

  /**
   * The price table, from the server.
   *
   * `null` means the call failed, which the paywall shows as "no price" rather
   * than as a number: a learner must never be shown an amount the app made up.
   */
  async getPricing(): Promise<{
    prices: Array<{ product: string; amountCents: number; currency: string; group: string; cell: number | null }>;
    group: string;
    currency?: string;
    unproven?: boolean;
    experimentEnabled?: boolean;
  } | null> {
    try {
      if (!this.hasServer()) return null;
      const token = await this.getEffectiveAuthToken();
      const res = await fetch(`${this.baseUrl}/pricing`, {
        method: 'GET',
        headers: token ? { Authorization: 'Bearer ' + token } : {},
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (!Array.isArray(data?.prices)) return null;
      return data;
    } catch (e) {
      console.warn('Pricing fetch failed:', e);
      return null;
    }
  }

  // --- The free B1 mock (/mock/start) ---

  /**
   * Claim a mock seat.
   *
   * The server decides whether this is the one free mock, a credit or a paid
   * repeat, and returns the brief (parts, timings, topic) it should render plus
   * what the debrief may show. The client never decides either — `sessionId` is
   * the idempotency key, so a retry after a dropped connection replays the same
   * answer instead of spending a second credit.
   */
  async startMock(sessionId: string, idToken?: string): Promise<MockStartResponse> {
    const token = await this.getEffectiveAuthToken(idToken);
    if (!token) {
      // A learner whose row says logged-in but whose session token is missing or
      // stale must NOT be told to "sign in with Google first" — that copy is for
      // the signed-out case only, and telling a signed-in learner to sign in
      // again reads as a lie (the profile header shows ✓ connected).
      const user = await db.users.get('current_user');
      const signedIn = Boolean(user?.isLoggedIn);
      return {
        allowed: false,
        code: 'UNAUTHENTICATED',
        message: signedIn
          ? 'انتهت جلسة الدخول. سجّل الدخول من جديد من «الملف» ثم جرّب المحاولة.'
          : 'يرجى تسجيل الدخول بحساب Google أولاً، ثم جرّب المحاولة.',
      };
    }
    try {
      const res = await fetch(`${this.baseUrl}/mock/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ session_id: sessionId }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data) return data as MockStartResponse;
      return {
        allowed: false,
        code: data?.code || 'MOCK_UNAVAILABLE',
        message: data?.message || 'تعذّر بدء المحاكاة الآن. يرجى المحاولة لاحقاً.',
        debrief: data?.debrief,
      };
    } catch (e) {
      return { allowed: false, code: 'MOCK_UNAVAILABLE', message: 'تعذّر الاتصال بالخادم، تحقق من اتصالك بالإنترنت.' };
    }
  }

  // --- Subscription Status Check (/check-status) ---

  async checkSubscriptionStatus(idToken?: string): Promise<{
    active: boolean;
    /**
     * B2: whether the SERVER answered. Every failure path below returns
     * `active: false` so a caller cannot mistake "no" for "we do not know" — but
     * only a real answer may change what the app stores about a learner's
     * subscription. `false` here means the value is this device's own guess.
     */
    checked: boolean;
    daysRemaining?: number;
    expiresAt?: string | null;
    serverTime?: string;
    /**
     * V31: the free-conversation allowance, from the ledger that owns it.
     * `null` means the Worker could not read the ledger — unknown, NOT zero —
     * so the paywall can say so instead of inventing a number.
     */
    freeSessionsRemaining?: number | null;
    maxFreeSessions?: number | null;
  }> {
    const token = await this.getEffectiveAuthToken(idToken);
    if (!token) {
      const user = await db.users.get('current_user');
      if (user?.subscriptionExpiresAt) {
        const isActive = new Date(user.subscriptionExpiresAt).getTime() > Date.now();
        return { active: isActive, checked: false, expiresAt: user.subscriptionExpiresAt, freeSessionsRemaining: null };
      }
      return { active: false, checked: false, expiresAt: null, freeSessionsRemaining: null };
    }

    try {
      const res = await fetch(`${this.baseUrl}/check-status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({}),
      });

      if (res.ok) {
        const data = await res.json();
        // An error body is "not answered", not "free plan": an older deploy sends
        // it with HTTP 200, and `res.ok` alone must never rewrite a stored plan.
        if (data && (data.error || data.reason)) return { active: false, checked: false, freeSessionsRemaining: null };
        const remaining = data.free_sessions_remaining;
        return {
          active: !!data.active,
          checked: true,
          daysRemaining: data.days_remaining ?? 0,
          expiresAt: data.expiresAt || null,
          serverTime: data.server_time,
          freeSessionsRemaining: typeof remaining === 'number' ? remaining : null,
          maxFreeSessions: typeof data.max_free_sessions === 'number' ? data.max_free_sessions : null,
        };
      }
    } catch (e) {
      console.warn('Check subscription failed:', e);
    }
    return { active: false, checked: false, freeSessionsRemaining: null };
  }

  // --- Referral Program (/referral/info, /referral/claim) ---

  async getReferralInfo(idToken?: string): Promise<{
    referral_code: string;
    reward_months: number;
    verified_referrals: number;
    pending_referrals: number;
    total_reward_months: number;
    referrals: Array<{ invited_email_masked: string; status: 'pending' | 'verified'; awarded_at: string | null }>;
  } | null> {
    // With no worker origin configured this would become a same-origin
    // `POST /referral/info`, which every host answers with a 404 — a guaranteed
    // failed request logged on the Profile screen for a call that can never
    // succeed (measured: four such 404s on `/app/profile`). Refuse to send it,
    // the same way the AI endpoints do, instead of probing a URL we know is wrong.
    if (!this.baseUrl) return null;
    const token = await this.getEffectiveAuthToken(idToken);
    if (!token) return null;
    try {
      const res = await fetch(`${this.baseUrl}/referral/info`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({}),
      });
      if (res.ok) {
        const data = await res.json();
        if (data && typeof data.referral_code === 'string') return data;
      }
    } catch (e) {
      console.warn('Referral info fetch failed:', e);
    }
    return null;
  }

  /**
   * The signed-in learner's own partner link (`POST /affiliate/me`).
   *
   * The server creates the row on the first call and returns the same one after
   * that, so this is safe to call every time the screen opens. It answers with
   * the code and the programme's public terms only — never contact or payout
   * details, which stay in the admin surface.
   */
  async getPartnerInfo(idToken?: string): Promise<{
    code: string;
    status: 'active' | 'paused';
    rate: number;
    approvalDays: number;
    minPayoutCents: number;
    payoutMethods: string[];
  } | null> {
    // Same reason as `getReferralInfo`: with no worker origin this would POST to
    // the app's own static host and log a guaranteed 404 on every visit.
    if (!this.baseUrl) return null;
    const token = await this.getEffectiveAuthToken(idToken);
    if (!token) return null;
    try {
      const res = await fetch(`${this.baseUrl}/affiliate/me`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({}),
      });
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      if (!data || data.ok !== true || typeof data.code !== 'string') return null;
      return {
        code: data.code,
        status: data.status === 'paused' ? 'paused' : 'active',
        rate: typeof data.rate === 'number' ? data.rate : 0.2,
        approvalDays: typeof data.approvalDays === 'number' ? data.approvalDays : 14,
        minPayoutCents: typeof data.minPayoutCents === 'number' ? data.minPayoutCents : 2000,
        payoutMethods: Array.isArray(data.payoutMethods) ? data.payoutMethods : [],
      };
    } catch (e) {
      console.warn('Partner info fetch failed:', e);
      return null;
    }
  }

  async claimReferral(code: string, idToken?: string): Promise<{
    success: boolean;
    status?: 'pending' | 'verified';
    error?: string;
    errorCode?: string;
  }> {
    if (!this.baseUrl) {
      return { success: false, errorCode: 'WORKER_URL_MISSING', error: 'تعذر الاتصال بالخادم: رابط الخادم غير مضبوط في هذا الإصدار.' };
    }
    const token = await this.getEffectiveAuthToken(idToken);
    if (!token) {
      return { success: false, errorCode: 'UNAUTHENTICATED', error: 'يرجى تسجيل الدخول أولاً لتطبيق كود الإحالة.' };
    }
    const cleanCode = code.trim().toUpperCase();
    if (!cleanCode) {
      return { success: false, errorCode: 'MALFORMED', error: 'يرجى إدخال كود الإحالة.' };
    }
    try {
      const res = await fetch(`${this.baseUrl}/referral/claim`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({ referral_code: cleanCode }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        return { success: true, status: data.status || 'pending' };
      }
      const errorMap: Record<string, string> = {
        INVALID_REFERRAL: 'كود الإحالة غير صحيح. تأكد من كتابته بدقة.',
        SELF_REFERRAL: 'لا يمكن استخدام كود الإحالة الخاص بك.',
        ALREADY_REFERRED: 'تم ربط حسابك بكود إحالة مسبقاً.',
        ONLY_FOR_NEW_ACCOUNTS: 'كود الإحالة متاح للحسابات الجديدة غير المشتركة فقط.',
      };
      return {
        success: false,
        errorCode: data.code || 'UNKNOWN',
        error: errorMap[data.code] || 'تعذر تطبيق كود الإحالة. حاول لاحقاً.',
      };
    } catch {
      return { success: false, errorCode: 'NETWORK', error: 'تعذر الاتصال بالخادم، تحقق من اتصالك بالإنترنت.' };
    }
  }

  // --- Progress Sync (/progress/sync) ---

  async syncProgress(idToken: string): Promise<boolean> {
    if (!idToken || !(await this.isCurrentSession(idToken))) return false;
    const ownerAccountId = await this.queueOwner();

    try {
      const user = await db.users.get('current_user');
      const trainings = await db.scenario_training.toArray();
      const savedWords = await db.saved_words.toArray();
      const mistakes = await db.mistakes.toArray();
      const sessions = await db.sessions.toArray();

      // Snapshot the session events we are about to send, so a successful sync
      // clears exactly those from the durable queue (never events queued mid-flight).
      const dailyPayload = await buildDailyPayload();
      const sentSessionEventIds = dailyPayload.events
        .filter((event) => event.type === 'session')
        .map((event) => event.id);

      const payload: ProgressPayload = {
        stats: {
          level: user?.cefrLevel || 'A1',
          streak_days: user?.streakDays || 0,
          total_points: user?.totalXp || 0,
          last_active_date: user?.lastActiveDate || null,
          updated_at: Date.now(),
        },
        trainings: trainings.map((t) => ({
          scenario_id: t.scenarioId,
          studied_at: t.studiedAt,
          quiz_attempted: t.quizAttempted,
          last_score: t.lastScore,
          effective_level: t.effectiveLevel,
          updated_at: t.updatedAt || Date.now(),
        })),
        saved_word_ids: savedWords.map((sw) => sw.wordId),
        mistakes: mistakes.map((m) => ({
          id: m.id,
          sync_id: m.syncId || `${m.userId}:${m.scenarioId}:${m.timestamp}:${m.original}`,
          user_id: m.userId,
          scenario_id: m.scenarioId,
          original: m.original,
          corrected: m.corrected,
          grammar_rule: m.grammarRule,
          grammar_id: m.grammarId,
          grammar_reference: m.grammarReference ? {
            id: m.grammarReference.id,
            title_ar: m.grammarReference.titleAr,
            rule_ar: m.grammarReference.ruleAr,
            rule_de: m.grammarReference.ruleDe,
            example_de: m.grammarReference.exampleDe,
          } : undefined,
          roast_comment: m.roastComment,
          timestamp: m.timestamp,
          was_hint_used: m.wasHintUsed,
          is_mastered: !!m.isMastered,
          updated_at: m.updatedAt || m.timestamp,
        })),
        // Server-authoritative daily ledger: the device reports what it measured
        // (and, once, its offset + completed-day history). The server owns the day.
        daily: dailyPayload,
        session_summaries: sessions.map((s) => ({
          id: s.id,
          scenario_id: s.scenarioId,
          scenario_title: s.scenarioTitle,
          cefr_level: s.cefrLevel,
          sentences_spoken: s.sentencesSpoken,
          words_learned: s.wordsLearned,
          accuracy_percent: s.accuracyPercent,
          duration_seconds: s.durationSeconds,
          timestamp: s.timestamp,
          independent_sentences: s.independentSentences ?? 0,
          hint_assisted_sentences: s.hintAssistedSentences ?? 0,
          updated_at: s.updatedAt || s.timestamp,
        })),
      };

      if (!(await this.isCurrentSession(idToken))) return false;
      const { ok, daily } = await this.postProgressPayload(payload, idToken);
      if (!(await this.isCurrentSession(idToken))) return false;
      await db.transaction('rw', [db.users, db.sync_queue], async () => {
        if (!(await this.isCurrentSession(idToken))) return;
        if (ok) {
          await adoptDailyAuthority(daily, idToken);
          clearDailyEvents(sentSessionEventIds);
        } else {
          await this.queueSyncPayload(payload, ownerAccountId);
        }
      });
      if (ok) await this.flushPendingSync(idToken);
      return ok;
    } catch (e) {
      console.error('Progress sync failed:', e);
      return false;
    }
  }

  private async postProgressPayload(payload: ProgressPayload, idToken?: string): Promise<{ ok: boolean; daily?: DailyAuthority }> {
    try {
      const token = await this.getEffectiveAuthToken(idToken);
      if (!(await this.isCurrentSession(token))) return { ok: false };
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      headers['Authorization'] = 'Bearer ' + token;
      // Attach the revision this device last saw, so the server can signal a
      // lost race (409) instead of silently applying a merge against stale
      // state. Old servers ignore the extra field; first sync sends none.
      const user = await db.users.get('current_user');
      const bodyPayload = user?.syncRev != null ? { ...payload, base_rev: user.syncRev } : payload;
      const res = await fetch(`${this.baseUrl}/progress/sync`, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyPayload),
      });
      if (!(await this.isCurrentSession(token))) return { ok: false };
      if (res.status === 409) {
        // Conflict: another device committed since our last read. Refetch the
        // server state (which re-merges into local data via restoreProgress —
        // never wiping local rows), then retry ONCE with the fresh revision.
        await this.restoreProgress(token);
        if (!(await this.isCurrentSession(token))) return { ok: false };
        const fresh = await db.users.get('current_user');
        const retry = await fetch(`${this.baseUrl}/progress/sync`, {
          method: 'POST',
          headers,
          body: JSON.stringify(fresh?.syncRev != null ? { ...payload, base_rev: fresh.syncRev } : payload),
        });
        if (!retry.ok) return { ok: false };
        const retryBody = await retry.json().catch(() => ({}));
        if (!(await this.isCurrentSession(token))) return { ok: false };
        if (retryBody?.rev != null) await this.storeSyncRev(Number(retryBody.rev), token);
        return { ok: !retryBody?.error, daily: retryBody?.daily };
      }
      if (!res.ok) return { ok: false };
      // A 200 carrying an error body is NOT a stored payload. The legacy worker
      // answered an expired session exactly that way, and trusting `res.ok` alone
      // made flushPendingSync delete progress it had just failed to save.
      const body = await res.json().catch(() => ({}));
      if (!(await this.isCurrentSession(token))) return { ok: false };
      if (body?.rev != null) await this.storeSyncRev(Number(body.rev), token);
      return { ok: !body?.error, daily: body?.daily };
    } catch (e) {
      return { ok: false };
    }
  }

  /** Persists the server's monotonic sync revision (memory-safe: advisory). */
  private async storeSyncRev(rev: number, token: string): Promise<void> {
    if (!Number.isFinite(rev) || rev < 0) return;
    try {
      await db.users.where('id').equals('current_user').modify((user) => {
        if (user.sessionToken === token) user.syncRev = rev;
      });
    } catch { /* non-fatal: worst case the next sync is treated as legacy */ }
  }

  private async queueSyncPayload(payload: ProgressPayload, ownerAccountId?: string): Promise<void> {
    await db.sync_queue.add({
      ownerAccountId,
      payload,
      createdAt: Date.now(),
      attempts: 0,
      nextRetryAt: Date.now(),
    });
  }

  async flushPendingSync(idToken?: string): Promise<void> {
    const token = await this.getEffectiveAuthToken(idToken);
    if (!token || !(await this.isCurrentSession(token))) return;
    const owner = await this.queueOwner();
    if (!owner) return;
    const user = await db.users.get('current_user');
    const owners = new Set([owner]);
    // Upgrade continuity: previously signed-in users bound new snapshots to
    // their verified Google email before the subject field was introduced.
    if (user?.email) owners.add(`email:${user.email.trim().toLowerCase()}`);
    const pending = await db.sync_queue.where('nextRetryAt').belowOrEqual(Date.now()).toArray();
    for (const item of pending) {
      if (!item.ownerAccountId || !owners.has(item.ownerAccountId)) continue;
      if (!(await this.isCurrentSession(token))) return;
      const { ok, daily } = await this.postProgressPayload(item.payload as ProgressPayload, token);
      if (!(await this.isCurrentSession(token))) return;
      await db.transaction('rw', [db.users, db.sync_queue], async () => {
        if (!(await this.isCurrentSession(token))) return;
        if (ok) {
          await adoptDailyAuthority(daily, token);
          const sentIds = (item.payload as ProgressPayload).daily?.events
            ?.filter((event) => event.type === 'session')
            .map((event) => event.id) ?? [];
          clearDailyEvents(sentIds);
          if (item.id != null) await db.sync_queue.delete(item.id);
        } else if (item.id != null) {
          await db.sync_queue.update(item.id, {
            attempts: item.attempts + 1,
            nextRetryAt: Date.now() + Math.min(60 * 60 * 1000, 1000 * 2 ** Math.min(item.attempts, 10)),
          });
        }
      });
    }
  }

  // --- Progress Restore (/progress/get) ---

  async restoreProgress(idToken?: string): Promise<boolean> {
    const token = await this.getEffectiveAuthToken(idToken);
    if (!token || !(await this.isCurrentSession(token))) return false;
    // Retry queued writes opportunistically; restoration itself remains UI-blocking only on its read.
    void this.flushPendingSync(token);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token,
      };
      const res = await fetch(`${this.baseUrl}/progress/get`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });

      if (res.ok) {
        const data = await res.json();
        return await db.transaction('rw', [db.users, db.scenario_training, db.mistakes,
          db.sessions, db.saved_words], async () => {
        if (!(await this.isCurrentSession(token))) return false;
        if (data && data.stats) {
          // Track the server revision so the next sync can send base_rev.
          if (data.rev != null) await this.storeSyncRev(Number(data.rev), token);
          const localTrainings = await db.scenario_training.toArray();
          const localMistakes = await db.mistakes.toArray();
          const localSessions = await db.sessions.toArray();
          const localUser = await db.users.get('current_user');
          const localPayload: ProgressPayload = {
            stats: {
              level: localUser?.cefrLevel || 'A1',
              streak_days: localUser?.streakDays || 0,
              total_points: localUser?.totalXp || 0,
              last_active_date: localUser?.lastActiveDate || null,
              updated_at: localUser?.updatedAt || 0,
            },
            trainings: localTrainings.map((t) => ({ scenario_id: t.scenarioId, studied_at: t.studiedAt, quiz_attempted: t.quizAttempted, last_score: t.lastScore, effective_level: t.effectiveLevel, updated_at: t.updatedAt })),
            saved_word_ids: (await db.saved_words.toArray()).map((w) => w.wordId),
            mistakes: localMistakes.map((m) => ({ ...m, sync_id: m.syncId || `${m.userId}:${m.scenarioId}:${m.timestamp}:${m.original}`, is_mastered: m.isMastered, updated_at: m.updatedAt || m.timestamp })),
            session_summaries: localSessions,
          };
          const merged = mergeProgressPayloads(localPayload, {
            stats: data.stats,
            trainings: data.trainings || [],
            saved_word_ids: data.saved_word_ids || [],
            mistakes: data.mistakes || [],
            session_summaries: data.session_summaries || data.sessions || [],
          });
          const stats = merged.stats;
          // Server-authoritative day: the overlay on stats already carries the
          // server's XP/streak; adopt the ledger snapshot so the panel/rank and the
          // next sync all agree with it.
          if (data.daily) await adoptDailyAuthority(data.daily, token);
          await db.users.update('current_user', {
            cefrLevel: stats.level || 'A1',
            streakDays: stats.streak_days ?? 0,
            totalXp: stats.total_points ?? 0,
            lastActiveDate: stats.last_active_date || null,
            updatedAt: stats.updated_at || data.updated_at || Date.now(),
          });

          if (merged.trainings.length > 0) {
            const mappedTrainings = merged.trainings.map((t: any) => ({
              scenarioId: t.scenario_id,
              userId: 'current_user',
              studiedAt: t.studied_at || null,
              quizAttempted: !!t.quiz_attempted,
              lastScore: t.last_score ?? 0,
              effectiveLevel: t.effective_level || 'A1',
              updatedAt: t.updated_at || Date.now(),
            }));
            await db.scenario_training.bulkPut(mappedTrainings);
          }

          if (merged.saved_word_ids.length > 0) {
            const mappedSavedWords = merged.saved_word_ids.map((id: number) => ({
              wordId: id,
              savedAt: Date.now(),
            }));
            await db.saved_words.bulkPut(mappedSavedWords);
          }

          if (merged.mistakes.length > 0) {
            await db.mistakes.bulkPut(merged.mistakes.map((m: any) => ({
              id: m.id,
              syncId: m.sync_id || m.syncId,
              userId: m.user_id || m.userId || 'current_user',
              scenarioId: m.scenario_id || m.scenarioId,
              original: m.original || '',
              corrected: m.corrected || '',
              grammarRule: m.grammar_rule || m.grammarRule || '',
              grammarId: typeof (m.grammar_id || m.grammarId) === 'string' && /^[a-z0-9_]{1,80}$/i.test(m.grammar_id || m.grammarId) ? m.grammar_id || m.grammarId : undefined,
              grammarReference: m.grammar_reference && typeof m.grammar_reference.id === 'string' && m.grammar_reference.id === (m.grammar_id || m.grammarId) && /^[a-z0-9_]{1,80}$/i.test(m.grammar_reference.id)
                ? {
                    id: m.grammar_reference.id,
                    titleAr: typeof m.grammar_reference.title_ar === 'string' ? m.grammar_reference.title_ar.slice(0, 160) : '',
                    ruleAr: typeof m.grammar_reference.rule_ar === 'string' ? m.grammar_reference.rule_ar.slice(0, 320) : '',
                    ruleDe: typeof m.grammar_reference.rule_de === 'string' ? m.grammar_reference.rule_de.slice(0, 320) : '',
                    exampleDe: typeof m.grammar_reference.example_de === 'string' ? m.grammar_reference.example_de.slice(0, 240) : '',
                  }
                : undefined,
              roastComment: m.roast_comment || m.roastComment,
              timestamp: m.timestamp || Date.now(),
              wasHintUsed: !!(m.was_hint_used ?? m.wasHintUsed),
              isMastered: !!(m.is_mastered ?? m.isMastered),
              updatedAt: m.updated_at || m.updatedAt || m.timestamp || Date.now(),
            })));
          }
          if (merged.session_summaries.length > 0) {
            await db.sessions.bulkPut(merged.session_summaries.map((s: any) => ({
              id: s.id,
              scenarioId: s.scenario_id || s.scenarioId,
              scenarioTitle: s.scenario_title || s.scenarioTitle || '',
              cefrLevel: s.cefr_level || s.cefrLevel || 'A1',
              sentencesSpoken: s.sentences_spoken ?? s.sentencesSpoken ?? 0,
              wordsLearned: s.words_learned ?? s.wordsLearned ?? 0,
              accuracyPercent: s.accuracy_percent ?? s.accuracyPercent ?? 0,
              durationSeconds: s.duration_seconds ?? s.durationSeconds ?? 0,
              timestamp: s.timestamp || Date.now(),
              independentSentences: s.independent_sentences ?? s.independentSentences ?? 0,
              hintAssistedSentences: s.hint_assisted_sentences ?? s.hintAssistedSentences ?? 0,
              updatedAt: s.updated_at ?? s.updatedAt ?? s.timestamp ?? Date.now(),
            })));
          }

          return true;
        }
        return false;
        });
      }
    } catch (e) {
      console.error('Progress restore failed:', e);
    }
    return false;
  }

  // --- Graded Writing (/ai/check-writing) ---

  /**
   * One model call, marked against the worker's rubric. Returns a typed failure
   * rather than throwing, because the screen must keep the learner's paragraph
   * on any error — losing what someone just wrote is the worst possible outcome
   * of an AI hiccup.
   */
  async checkWriting(params: {
    text: string;
    taskType: WritingTaskType;
    cefrLevel: CEFRLevel;
    scenarioTitle: string;
    targetPhrases?: string[];
    idToken?: string;
  }): Promise<
    | { ok: true; feedback: WritingFeedback; taskType: WritingTaskType }
    | { ok: false; code: string; error: string }
  > {
    const token = await this.getEffectiveAuthToken(params.idToken);
    if (!token) {
      return { ok: false, code: 'UNAUTHENTICATED', error: 'انتهت جلسة الدخول. سجّل الدخول من جديد ثم أعد المحاولة — نصّك محفوظ هنا.' };
    }
    try {
      const res = await fetch(`${this.baseUrl}/ai/check-writing`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({
          text: params.text,
          task_type: params.taskType,
          cefr_level: params.cefrLevel,
          scenario_title: params.scenarioTitle,
          target_phrases: params.targetPhrases || [],
          // The teacher's note and every explanation come back in the language
          // the learner is reading the app in — not always Arabic.
          native_lang: currentLanguagePair().uiLanguage,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.feedback) {
        return {
          ok: true,
          feedback: data.feedback as WritingFeedback,
          taskType: (data.task_type as WritingTaskType) || params.taskType,
        };
      }
      return { ok: false, code: data?.code || 'WRITING_FAILED', error: this.writingErrorMessage(res.status, data) };
    } catch (e) {
      logNetwork('ai/check-writing', `Writing check failed: ${e instanceof Error ? e.message : String(e)}`);
      return {
        ok: false,
        code: 'NETWORK_ERROR',
        error: 'تعذر الوصول إلى الخادم. نصّك محفوظ هنا — أعد المحاولة عند عودة الاتصال.',
      };
    }
  }

  /**
   * The dictionary answer for a word the shipped glossary does not know (V30).
   *
   * Cache and folding live in `lexemeLookup.ts` (the file budget); this method is
   * only the transport, so its timeout and auth behave like every other endpoint.
   */
  async lookupLexeme(word: string, cefrLevel: string): Promise<LexemeLookupResult> {
    const token = await this.getEffectiveAuthToken();
    if (!token) {
      return { ok: false, code: 'UNAUTHENTICATED', error: 'سجّل الدخول من جديد ليُبحث عن الكلمة.' };
    }
    const nativeLang = currentLanguagePair().uiLanguage;
    return lookupLexeme(word, cefrLevel, async (clean, level) => {
      recordAiCall('lexeme');
      const res = await fetchWithTimeout(`${this.baseUrl}/ai/lexeme`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ word: clean, cefr_level: level, native_lang: nativeLang }),
      });
      logNetwork('ai/lexeme', `HTTP ${res.status}`);
      return { status: res.status, body: await res.json().catch(() => ({})) };
    }, nativeLang);
  }

  /** Server messages are Arabic and specific (too short, wrong task); use them when present. */
  private writingErrorMessage(status: number, data: any): string {
    if (typeof data?.message === 'string' && data.message.trim()) return data.message;
    if (status === 402) return 'التصحيح الكتابي متاح ضمن الاشتراك بعد انتهاء الجلسات المجانية. رقّي حسابك لمتابعة الكتابة.';
    if (status === 429) return 'وصلت إلى الحد المسموح من الطلبات الآن. جرّب بعد دقيقة — نصّك محفوظ.';
    if (status === 503) return 'خدمة التصحيح غير متاحة مؤقتاً. جرّب بعد قليل — نصّك محفوظ.';
    if (status === 401) return 'انتهت جلسة الدخول. سجّل الدخول من جديد — نصّك محفوظ هنا.';
    return 'تعذر تصحيح النص الآن. نصّك محفوظ هنا — أعد المحاولة.';
  }

  // --- Ask Katzu (/ai/ask, V28 Stage 2A) ---

  /**
   * One question about German in, one validated answer out. Never throws: the
   * screen keeps the learner's question on any failure and shows an Arabic
   * message, exactly like the writing screen keeps a paragraph.
   */
  async askKatzu(params: {
    question: string;
    cefrLevel: CEFRLevel;
    idToken?: string;
  }): Promise<
    | { ok: true; answer: AskAnswer; dailyLimit: number; isPro: boolean }
    | { ok: false; code: string; error: string }
  > {
    const token = await this.getEffectiveAuthToken(params.idToken);
    if (!token) {
      return {
        ok: false,
        code: 'UNAUTHENTICATED',
        error: 'انتهت جلسة الدخول. سجّل الدخول من جديد ثم أعد المحاولة — سؤالك محفوظ هنا.',
      };
    }
    try {
      const res = await fetch(`${this.baseUrl}/ai/ask`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({
          question: params.question,
          cefr_level: params.cefrLevel,
          native_lang: currentLanguagePair().uiLanguage,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.answer) {
        return {
          ok: true,
          answer: data.answer as AskAnswer,
          dailyLimit: Number(data?.quota?.daily_limit) || 0,
          isPro: data?.quota?.is_pro === true,
        };
      }
      // 429 is a quota or rate limit: retrying immediately cannot succeed, so it
      // gets a stable code the screen uses to hide the retry button.
      const code = res.status === 429 ? 'RATE_LIMIT_EXCEEDED' : data?.code || 'ASK_FAILED';
      return { ok: false, code, error: this.askErrorMessage(res.status, data) };
    } catch (e) {
      logNetwork('ai/ask', `Ask failed: ${e instanceof Error ? e.message : String(e)}`);
      return {
        ok: false,
        code: 'NETWORK_ERROR',
        error: 'تعذر الوصول إلى الخادم. سؤالك محفوظ هنا — أعد المحاولة عند عودة الاتصال.',
      };
    }
  }

  /** Server messages are Arabic and specific; use them when present. */
  private askErrorMessage(status: number, data: any): string {
    if (typeof data?.message === 'string' && data.message.trim()) return data.message;
    if (status === 429) return 'وصلت إلى حدّ أسئلة اليوم. جرّب غداً أو رقِّ حسابك — سؤالك محفوظ.';
    if (status === 413) return 'سؤالك أطول من المسموح. اختصره قليلاً — سؤالك محفوظ.';
    if (status === 503) return 'مساعد كَاتْزُو غير متاح مؤقتاً. جرّب بعد قليل — سؤالك محفوظ.';
    if (status === 401) return 'انتهت جلسة الدخول. سجّل الدخول من جديد — سؤالك محفوظ هنا.';
    return 'تعذر الحصول على شرح الآن. سؤالك محفوظ هنا — أعد المحاولة.';
  }

  // --- Speech recognition (/ai/transcribe) ---

  /**
   * One recording in, one German sentence out.
   *
   * Throws a coded error rather than returning an empty string: the caller has to
   * be able to tell "I could not reach the recogniser" from "the learner said
   * nothing", because the first is a retry and the second is a re-record. Every
   * failure carries the worker's Arabic message, which says which one it is.
   */
  async transcribeAudio(
    audio: { base64: string; mime: string },
    idToken?: string,
  ): Promise<{ text: string }> {
    const token = await this.getEffectiveAuthToken(idToken);
    if (!token) {
      const error: any = new Error('انتهت جلسة الدخول. سجّل الدخول من جديد ثم أعد التحدث — لن يُفقد شيء.');
      error.code = 'UNAUTHENTICATED';
      throw error;
    }
    const res = await fetchWithTimeout(
      `${this.baseUrl}/ai/transcribe`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
        body: JSON.stringify({ audio: audio.base64, mime: audio.mime }),
      },
      TRANSCRIBE_TIMEOUT_MS,
    );

    logNetwork('ai/transcribe', `HTTP ${res.status} (${Math.round(audio.base64.length / 1024)} KB audio)`);

    if (res.ok) {
      const data = await res.json().catch(() => ({} as any));
      return { text: typeof data?.text === 'string' ? data.text : '' };
    }

    const data = await res.json().catch(() => ({} as any));
    const codes: Record<number, string> = {
      401: 'UNAUTHENTICATED',
      402: 'PAYWALL_REQUIRED',
      403: 'PAYWALL_REQUIRED',
      413: 'AUDIO_TOO_LARGE',
      429: 'RATE_LIMIT_EXCEEDED',
      503: 'STT_UNAVAILABLE',
    };
    const error: any = new Error(
      data?.message || `تعذر التعرف على الصوت (رمز ${res.status}). اكتب جملتك أو أعد المحاولة.`,
    );
    error.code = data?.code || codes[res.status] || 'STT_FAILED';
    error.status = res.status;
    logError('ai/transcribe', `Transcription failed HTTP ${res.status} code=${error.code}`);
    throw error;
  }

  // --- Review Queue Sync (/review/sync) ---

  /**
   * One call, both directions: this device's queue goes up, the worker merges it
   * into the account's stored queue (it owns that rule) and returns the merged
   * result, which is adopted locally. That is also how a new phone gets its
   * schedule back — an empty local queue still returns the stored one.
   *
   * Offline or unsigned-in this is a no-op by design: the local queue remains
   * the learner's real queue, and nothing is queued or lost.
   */
  async syncReviewQueue(idToken?: string): Promise<boolean> {
    const token = await this.getEffectiveAuthToken(idToken);
    if (!token) return false;
    try {
      if (!(await this.isCurrentSession(token))) return false;
      const items = await loadReviewItems();
      if (!(await this.isCurrentSession(token))) return false;
      const res = await fetch(`${this.baseUrl}/review/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({ items }),
      });
      if (!res.ok) return false;
      const data = await res.json();
      if (!Array.isArray(data?.items)) return false;
      const normalizedItems = data.items.map((item: any) => ({
        ...item,
        grammarId: typeof (item?.grammarId || item?.grammar_id) === 'string' && /^[a-z0-9_]{1,80}$/i.test(item.grammarId || item.grammar_id)
          ? item.grammarId || item.grammar_id
          : undefined,
        grammarReference: (item?.grammar_reference || item?.grammarReference)?.id === (item?.grammarId || item?.grammar_id) && /^[a-z0-9_]{1,80}$/i.test(item?.grammarId || item?.grammar_id || '')
          ? {
              id: item.grammar_reference?.id || item.grammarReference?.id,
              titleAr: item.grammar_reference?.title_ar || item.grammarReference?.titleAr || '',
              ruleAr: item.grammar_reference?.rule_ar || item.grammarReference?.ruleAr || '',
              ruleDe: item.grammar_reference?.rule_de || item.grammarReference?.ruleDe || '',
              exampleDe: item.grammar_reference?.example_de || item.grammarReference?.exampleDe || '',
            }
          : undefined,
      }));
      return await db.transaction('rw', [db.users, db.review_items], async () => {
        if (!(await this.isCurrentSession(token))) return false;
        await adoptRemoteReviewItems(normalizedItems as ReviewItemEntity[]);
        return true;
      });
    } catch (e) {
      logNetwork('review/sync', `Review sync failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  // --- Session revocation (/auth/signout) ---
  // Best-effort: never blocks local sign-out; server session is revoked so a
  // stolen/copied token dies immediately instead of living out its 30-day TTL.
  async signOutSession(): Promise<boolean> {
    try {
      const token = await this.getEffectiveAuthToken();
      if (!token) return false;
      const res = await fetchWithTimeout(`${this.baseUrl}/auth/signout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({}),
      });
      return res.ok;
    } catch {
      return false; // network failure must not prevent local sign-out
    }
  }

  // --- Delete User Account & Cloud Data (/user/delete) ---

  /** Full server-side deletion result (Phase 3): success is true only when every
   * required deletion step completed; DELETE_INCOMPLETE is retryable. */
  async deleteAccount(idToken?: string): Promise<{ success: boolean; message?: string; code?: string; failedSteps?: string[] }> {
    const token = await this.getEffectiveAuthToken(idToken);
    if (!token) return { success: false, message: 'جلسة الدخول غير صالحة. سجّل الدخول وأعد المحاولة.' };
    try {
      const res = await fetch(`${this.baseUrl}/user/delete`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({}),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok && body.success) {
        return { success: true, message: body.message };
      }
      return {
        success: false,
        code: body.code,
        message: body.message || 'تعذر حذف الحساب. يرجى إعادة المحاولة.',
        failedSteps: Array.isArray(body.failed_steps) ? body.failed_steps : undefined,
      };
    } catch (e) {
      console.error('Delete account failed:', e);
      return { success: false, message: 'تعذر الاتصال بالخادم. تحقق من الاتصال وأعد المحاولة.' };
    }
  }

  // --- Data Export (/user/export, Phase 4) ---

  /** Downloads this learner's server-held data as katzu-data-export.json.
   * Returns false on network/auth failure without writing a file. */
  async exportUserData(idToken?: string): Promise<boolean> {
    const token = await this.getEffectiveAuthToken(idToken);
    if (!token) return false;
    try {
      const res = await fetch(`${this.baseUrl}/user/export`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({}),
      });
      if (!res.ok) return false;
      const text = await res.text();
      // Validate the payload is JSON before offering it as a download.
      JSON.parse(text);
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'katzu-data-export.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      return true;
    } catch (e) {
      console.error('Data export failed:', e);
      return false;
    }
  }

}

export const workerClient = new WorkerClient();

/**
 * Re-fetches the curriculum into the local cache. Screens that show a
 * "content unavailable" state retry through this instead of reloading the page:
 * their live queries read Dexie, so the screen fills in once the cache does.
 * Never throws — a failed refresh leaves the screen's own empty state in place.
 */
export async function refreshCurriculumCache(): Promise<void> {
  try {
    const scenarios = await workerClient.fetchScenarios();
    await Promise.allSettled([
      workerClient.fetchVocabulary(),
      ...scenarios.slice(0, 5).map((scenario) => workerClient.fetchScenarioDetail(scenario.id)),
    ]);
  } catch (error) {
    console.error('Curriculum refresh failed:', error);
  }
}
