// TypeScript models mapping Android Kotlin Models.kt & ContentEntities.kt

/**
 * The five teaching levels (docs/agent/LEVEL-SPEC.md). A0 ("from zero") sits
 * below A1; stored content keeps using A1–B2 — A0 pools arrive with the
 * a0-foundations module (V21 Phase 5).
 */
export type CEFRLevel = 'A0' | 'A1' | 'A2' | 'B1' | 'B2';
export type SessionMode = 'practice' | 'real';

/**
 * Which side of a review card the learner is asked to produce. `ar_to_de` shows
 * the Arabic and asks for the German; `de_to_ar` shows the German and asks for
 * the meaning. Both directions are real retrieval and both ship (V28 Stage 1B).
 */
export type ReviewDirection = 'ar_to_de' | 'de_to_ar';

/**
 * Why the learner is learning German. This is the one personalisation input the
 * product thesis says matters most: someone preparing for a job needs the
 * Bürgeramt and the interview, while someone already here needs the doctor and
 * the landlord. Choosing a goal must visibly change what the home screen asks
 * for, otherwise the question was data collection, not personalisation.
 */
export type LearnerGoal =
  // The four original stored values. Kept so every existing profile row keeps
  // meaning; the signup question now asks the five below instead.
  | 'daily_life'
  | 'work'
  | 'university'
  | 'exam'
  // The five signup answers (Phase 4). Additive, never a migration.
  | 'family'
  | 'study'
  | 'travel'
  | 'general';

/** Where the learner is in the move: it decides which situations are urgent. */
export type ArrivalStatus = 'preparing' | 'recently_arrived' | 'living_in_germany';

/** What an optional target date refers to. */
export type TargetDateKind = 'move' | 'exam' | 'job';

/**
 * What the learner has tried before Katzu.
 *
 * It is asked once, and it changes one decision honestly: whether the placement
 * check is offered first (someone who has studied German before should not be
 * started at A1 on a guess) or the learner can simply begin. It never sets a
 * level by itself — only the check does that.
 */
export type PreviousGerman = 'first_time' | 'some_basics' | 'can_hold';

/** Presets the onboarding offers for daily study time. */
export const DAILY_MINUTE_CHOICES = [5, 10, 20] as const;
export type DailyMinuteChoice = (typeof DAILY_MINUTE_CHOICES)[number];

export type TrailNodeStatus = 'MASTERED' | 'ACTIVE' | 'UPCOMING' | 'LOCKED';

export type GermanGender = 'MASCULINE' | 'FEMININE' | 'NEUTER' | 'PLURAL_ONLY' | 'NONE';

export type MessageSender = 'USER' | 'KATZU' | 'SYSTEM';

export type SarcasmLevel = 'DEADPAN' | 'SASSY' | 'GENTLE';

export interface ScenarioEntity {
  id: string;
  /** Authored ordering returned by the curriculum API. */
  sequence_order?: number;
  title_de: string;
  title_ar: string;
  ai_persona: string;
  category: string;
  icon: string;
  /** From-zero opener (V21): optional — only the foundations module carries one. */
  initial_message_a0?: string;
  initial_message_a1: string;
  initial_message_a2: string;
  initial_message_b1: string;
  initial_message_b2: string;
  /**
   * The scenario's own 16:9 artwork, set per scenario in the content editor.
   * Absent means "use the built-in placeholder for this scenario or category" —
   * never "no banner", because a card with no image is a card nobody taps.
   */
  banner_url?: string;
}

export interface StarterPhraseEntity {
  id: number;
  scenario_id: string;
  level: CEFRLevel;
  german: string;
  translation_en: string;
  translation_ar: string;
  translation_id?: string;
  sort_order: number;
}

export interface VocabularyEntity {
  id: number;
  german: string;
  article: 'der' | 'die' | 'das' | '' | null;
  plural: string | null;
  part_of_speech: string;
  translation_ar: string;
  translation_en: string;
  /**
   * Indonesian meaning, when the app has one for this word (the shipped
   * glossary does; a D1 vocabulary row does not yet). Optional so a content row
   * needs no migration and the card can fall back honestly.
   */
  translation_id?: string;
  example_de: string;
  example_ar: string;
  /** Example translation in English / Indonesian (D1 carries English today). */
  example_en?: string;
  example_id?: string;
  topic: string;
  level: CEFRLevel;
}

export interface GrammarEntity {
  id: string;
  title_ar: string;
  /** Localised titles when the content row carries them (D1 `title_en`). */
  title_en?: string;
  title_id?: string;
  rule_de: string;
  rule_en?: string;
  rule_id?: string;
  rule_ar: string;
  level: CEFRLevel;
  explanation_ar: string;
  /** Authored explanation in English / Indonesian; the helper falls back to `rule_de`. */
  explanation_en?: string;
  explanation_id?: string;
  example_de: string;
  example_ar: string;
  example_en?: string;
  example_id?: string;
}

/**
 * One completed run of a grammar lesson's own exercise set (V28 Stage 2B).
 * `sessionId` groups attempts made in one sitting, so two qualifying attempts in
 * the same sitting do not count as the two sessions a pass requires.
 */
export interface GrammarLessonAttempt {
  correct: number;
  total: number;
  at: number;
  sessionId: string;
}

/**
 * The learner's progress through one grammar-path lesson. Additive local state:
 * it records only attempts and a test-out stamp, and nothing here is content, so
 * it never reaches D1.
 */
export interface GrammarLessonProgressEntity {
  lessonId: string;
  attempts: GrammarLessonAttempt[];
  testedOutAt?: number;
  updatedAt: number;
}

/**
 * One local day's record of the three daily tasks (V28 Stage 3). Additive local
 * state, wiped on sign-out: the flags are monotonic (a task completed today never
 * un-completes), which is what makes the one-forgiven-day streak honest instead
 * of a re-derivation from fields that lose information. `dateKey` is the local
 * YYYY-MM-DD the day resets on.
 */
export interface DailyTaskEntity {
  dateKey: string;
  scenario: boolean;
  grammar: boolean;
  review: boolean;
  /** Graded review items today, for the batch's own progress display. */
  reviewReps: number;
  /** Set the moment all three tasks first completed; absent until then. */
  completedAt?: number;
  updatedAt: number;
}

/**
 * The server-authoritative daily ledger snapshot (V29). The SERVER owns the day
 * (derived from its own clock plus a locked UTC offset), so `totalXp` and
 * `streakDays` here override whatever the device computed locally — that is what
 * stops a device clock/timezone change from granting a fresh day. Written only by
 * `adoptDailyAuthority` after a sync; absent until the first server sync.
 */
export interface DailyAuthority {
  dayKey: string;
  /** The UTC offset locked on the first sync; later device changes are ignored. */
  offsetMinutes: number;
  xpToday: number;
  totalXp: number;
  streakDays: number;
  cap: number;
  earnedToday: boolean;
  tasks: { scenario: boolean; grammar: boolean; review: boolean };
  updatedAt: number;
}

export interface SavedWordEntity {
  wordId: number;
  savedAt: number;
}

export interface UserEntity {
  id: string; // 'current_user'
  email: string;
  googleAccountEmail?: string;
  displayName: string;
  /** @deprecated Security (Phase 1.1b): raw Google ID tokens are NEVER persisted.
   * Kept optional for schema compatibility with old local rows; credential use is
   * session tokens only. Sign-in converts the ID token to a session and discards it. */
  idToken?: string;
  sessionToken?: string;
  /** Google subject identifying the owner of retained offline sync work. */
  accountId?: string;
  isLoggedIn: boolean;
  subscriptionExpiresAt: string | null;
  isSubscriptionActive: boolean;
  lastCheckedAt: number;
  updatedAt: number;
  // Preferences & Progress
  cefrLevel: CEFRLevel;
  /** Set when the learner finished the placement check. */
  placementCompletedAt?: number;
  /** What the staircase estimated at that moment; `cefrLevel` may be overridden later. */
  placementEstimatedLevel?: CEFRLevel;
  /** Set when the learner chose to pick their own level instead of being measured. */
  placementSkippedAt?: number;
  streakDays: number;
  lastActiveDate: string; // YYYY-MM-DD
  totalXp: number;
  speechSpeed: number; // 0.8 or 1.0
  sarcasmLevel: SarcasmLevel;
  /**
   * Haptic feedback. Absent means ON: rows written before the setting existed
   * keep the designed feel, and only an explicit `false` turns it off.
   */
  hapticsEnabled?: boolean;
  freeSessionsRemaining: number;
  dailyGoalMinutes: number;
  weeklyGoalDays: number;
  // --- Onboarding preferences (all optional: rows written before onboarding
  // existed simply lack them, and the UI asks for what is missing instead of
  // assuming a value). `dailyMinutes` deliberately reuses `dailyGoalMinutes`
  // above rather than adding a duplicate field. ---
  /** Set once the learner finished the onboarding questions. */
  onboardingCompletedAt?: number;
  /** Epoch ms of when the learner dismissed the «أكمل تفضيلاتك» prompt. Hides
   * that prompt on every screen until onboarding completes — a dismissal is
   * once-per-learner, not once-per-screen. */
  onboardingPromptDismissedAt?: number;
  primaryGoal?: LearnerGoal;
  arrivalStatus?: ArrivalStatus;
  /** Last post-session answer to «كانت: سهلة / مناسبة / صعبة» — a small dial
   * for the next stage only; it never changes the level. */
  lastSessionEase?: 'easy' | 'ok' | 'hard';
  /** Self-reported prior exposure; decides the placement offer, never the level. */
  previousGerman?: PreviousGerman;
  /** Epoch ms of the learner's optional target date (move/exam/interview). */
  targetDate?: number;
  targetDateKind?: TargetDateKind;
  /** Epoch ms of when the one-time post-episode follow-up card (A4) was shown.
   * Optional + non-indexed: rows written before it exist simply lack it, and
   * the card is then offered once — never twice. */
  followUpCardSeenAt?: number;
  /** HH:mm the learner prefers to be reminded; display only, no notifications. */
  preferredReminderTime?: string;
  /** BCP-47 locale the learner's device reported (e.g. 'ar'). */
  locale?: string;
  /**
   * The language the app speaks to this learner in ('ar' | 'en' | 'id').
   * Additive and optional: a row written before the language matrix existed
   * simply lacks it, and the device's own choice is used instead. Never indexed,
   * so this needs no Dexie version bump.
   */
  uiLanguage?: 'ar' | 'en' | 'id';
  /**
   * The course this learner is on ('de' | 'nl'). Same additive contract as
   * `uiLanguage`. Only a course whose content is shipped is ever written here.
   */
  targetLanguage?: 'de' | 'nl';
  /** IANA timezone the learner's device reported (e.g. 'Europe/Berlin'). */
  timezone?: string;
  /** Server-side progress-sync revision this device last saw (base_rev for the
   * next sync; enables real conflict signalling instead of last-write-wins).
   * Optional + non-indexed: old rows simply lack it, no migration needed. */
  syncRev?: number;
  /** Server-authoritative daily ledger snapshot (V29). The server owns the day,
   * the daily XP cap and the streak; this is the last answer adopted, and it
   * overrides the device's local computation for both UI and the next sync. */
  dailyAuthority?: DailyAuthority;
  // --- Long memory (V21 Phase 3) — allow-listed facts only, never transcripts
  // or audio; the learner can view and delete every line of it in Settings. ---
  /** Where the learner needs German to actually work: a profession focus inside
   * the goal (medical / tech / other). Optional + non-indexed. */
  profession?: 'medical' | 'tech' | 'other';
  /** The city the learner names in conversation, remembered locally so the
   * persona can refer to it again. Visible/deletable in Settings. */
  city?: string;
  /** The learner's job, as they describe it. Local-only callback material. */
  jobTitle?: string;
}

export interface RedeemedCodeEntity {
  code: string;
  redeemedAt: number;
  monthsGranted: number;
}

/**
 * One derived line of the learner's long memory (V21 Phase 3): a recurring
 * mistake pattern or a weak vocabulary item. A VIEW, not a source of truth —
 * every row is rebuildable from `mistakes` and `review_items`, carries no
 * transcript or audio, and the learner can delete any line from Settings.
 */
export interface MemoryPatternEntity {
  /** Stable identity, e.g. `mistake:die Koffer` or `vocab:1042`. */
  patternId: string;
  kind: 'mistake' | 'vocab';
  /** What the learner keeps getting wrong (mistakes) or keeps forgetting (vocab). */
  labelAr: string;
  /** The German surface form, when one exists. */
  german?: string;
  /** How many times the pattern has been observed. */
  count: number;
  /** Epoch ms of the most recent observation. */
  lastSeenAt: number;
  /** Epoch ms of the row's own last rebuild — display/debug only. */
  updatedAt: number;
}

export interface SessionEntity {
  id: string; // UUID
  scenarioId: string;
  scenarioTitle: string;
  cefrLevel: CEFRLevel;
  sentencesSpoken: number;
  wordsLearned: number;
  accuracyPercent: number | null;
  durationSeconds: number;
  timestamp: number;
  wasIndependentOnly?: boolean;
  independentSentences?: number;
  hintAssistedSentences?: number;
  updatedAt?: number;
  mode?: SessionMode;
  /**
   * How many corrections this episode produced (V28 Stage 1D). Additive and
   * optional: rows written before this field simply lack it, so the report skips
   * the "versus your previous attempt" line instead of inventing a comparison.
   */
  mistakesCount?: number;
}

export interface ScenarioTrainingEntity {
  id?: string; // compound key scenarioId_userId
  scenarioId: string;
  userId: string;
  studiedAt: number | null;
  quizAttempted: boolean;
  lastScore: number;
  effectiveLevel: CEFRLevel;
  updatedAt: number;
  /**
   * Set when the learner deliberately chose "skip to conversation" at scenario
   * entry. It is an explicit override of the Study -> Quiz on-ramp only: it never
   * skips CEFR level gating or vocabulary injection into the live prompts, which
   * do not read this record at all. Absent on records written before this field.
   */
  trainingSkippedAt?: number;
}

export interface MistakeEntity {
  id?: number;
  syncId?: string;
  userId: string;
  scenarioId: string;
  original: string;
  corrected: string;
  grammarRule: string;
  /**
   * The Arabic meaning of the corrected sentence. Optional and additive: old
   * rows never stored it, so a correction without one is not shown in Review
   * (an Arabic rule label is not a meaning and cannot form a question).
   */
  meaningAr?: string;
  /** Optional link to the exact Guided Practice grammar row for this correction. */
  grammarId?: string;
  grammarReference?: {
    id: string;
    titleAr: string;
    ruleAr: string;
    ruleDe: string;
    exampleDe: string;
  };
  roastComment?: string;
  timestamp: number;
  wasHintUsed: boolean;
  isMastered?: boolean;
  updatedAt?: number;
}

/**
 * The kinds of knowledge the review engine schedules. Each drives how a review
 * prompt is rendered: vocabulary/phrases ask for a German production from the
 * Arabic meaning, mistakes ask for the corrected sentence from the rule that
 * was broken.
 */
export type ReviewKind = 'vocab' | 'phrase' | 'mistake';

/**
 * Self-assessed recall quality after the answer is revealed. Three grades are
 * deliberate: 'hard' and 'good' both advance the item, 'again' resets it. More
 * grades add decisions without adding learning.
 */
export type ReviewGrade = 'again' | 'hard' | 'good';

/**
 * One scheduled knowledge item. Kept local-first in Dexie: the review queue must
 * work offline, exactly like the rest of the learning loop, and it is wiped on
 * sign-out with all other user-scoped data.
 */
export interface ReviewItemEntity {
  id?: number;
  userId: string;
  kind: ReviewKind;
  /** Stable identity of the source row, so enrolment is idempotent. */
  refId: string;
  /** Dexie row id of the source mistake, when `kind === 'mistake'`. */
  sourceId?: number;
  /** The Arabic side — what the learner is asked to produce German for. */
  promptAr: string;
  /**
   * The same cue in English / Indonesian, stored when the item is created from
   * a vocabulary row or phrase. Older rows lack it; the task builder then tries
   * the shipped glossary before falling back to the Arabic prompt.
   */
  cueEn?: string;
  cueId?: string;
  /**
   * The Arabic meaning of the sentence, kept separately from the visible prompt
   * for corrections (where the prompt is an instruction). Additive: rows written
   * before this field fall back to `promptAr`.
   */
  meaningAr?: string;
  /** What the learner must produce in German. */
  answerDe: string;
  /** Optional German context (example sentence, or the learner's own earlier wording). */
  contextDe?: string;
  /** Arabic explanation revealed with the answer. */
  explanationAr?: string;
  /** Optional plural form, revealed with a vocabulary answer. */
  pluralDe?: string;
  /** Optional identity of the Guided Practice grammar row behind a correction. */
  grammarId?: string;
  grammarReference?: {
    id: string;
    titleAr: string;
    ruleAr: string;
    ruleDe: string;
    exampleDe: string;
  };
  scenarioId?: string;
  level?: CEFRLevel;
  /** Epoch ms when this item becomes due again. */
  dueAt: number;
  intervalDays: number;
  ease: number;
  reps: number;
  lapses: number;
  /** How many times the learner has graded it, for honest progress display. */
  reviews: number;
  lastReviewedAt?: number;
  /** Which language the learner produces. Assigned deterministically at enrolment. */
  direction?: ReviewDirection;
  /**
   * Set when the item fails `validateReviewItem` — hidden from every queue but
   * kept in the database, so existing bad items are suppressed, never deleted.
   */
  suppressed?: boolean;
  createdAt: number;
}

/**
 * A finished scenario's capability state, derived from recorded evidence only.
 * The order is the honest ladder: INTRODUCED means they met it, PRACTISING
 * means they worked it, INDEPENDENT means they produced it unaided, and
 * RETAINED means they succeeded again after the schedule brought it back.
 */
export type CapabilityState = 'NOT_STARTED' | 'INTRODUCED' | 'PRACTISING' | 'INDEPENDENT' | 'RETAINED';

export interface SyncQueueEntity {
  id?: number;
  /** Missing on legacy rows: retained in quarantine, never auto-uploaded. */
  ownerAccountId?: string;
  payload: unknown;
  createdAt: number;
  attempts: number;
  nextRetryAt: number;
}

export interface ChatMessage {
  id: string;
  sender: MessageSender;
  germanText: string;
  arabicTranslation?: string;
  /**
   * Lifecycle of a translation that arrives separately from the turn itself
   * (the scenario opener, which no AI call produces). Absent once
   * `arabicTranslation` is set; `'unavailable'` means the fetch failed and the
   * learner can retry it.
   */
  translationState?: 'pending' | 'unavailable';
  /** Arabic invitation to continue the conversation (KATZU messages only). */
  followupAr?: string;
  /**
   * «AI · model · ms · attempt n» — the hidden debug label (Settings toggle, off
   * by default). Built from the server's own turn metadata, never rendered
   * unless the learner turns the toggle on.
   */
  aiDebug?: string;
  hasCorrection?: boolean;
  originalMistake?: string;
  correctedGerman?: string;
  /**
   * Every error the LOCAL checker found, in fix order (meaning → grammar →
   * spelling → capitalisation). Each carries its own German chip label and
   * Arabic reason, so the card can explain all of them instead of one fragment.
   */
  correctionErrors?: Array<{
    category: 'meaning' | 'grammar' | 'spelling' | 'capitalisation';
    label: string;
    reasonAr: string;
    from: string;
    to: string;
  }>;
  /** The learner's whole sentence after every correction (not just the broken part). */
  correctedSentence?: string;
  /**
   * What the DETERMINISTIC corrector (germanChecker) found on this turn. The
   * chip may stay closed when the model read the sentence fine, but the report
   * and the mistake bank still count and store these — the corrector is the
   * honest, repeatable measure, never the model's opinion.
   */
  localErrorCount?: number;
  localOriginal?: string;
  localCorrected?: string;
  localRule?: string;
  roastComment?: string;
  grammarRule?: string;
  /** Exact grammar row Guided Practice selected, when it was part of this episode. */
  grammarId?: string;
  /** Bounded, server-resolved details for the linked row; absent outside that episode. */
  grammarReference?: {
    id: string;
    titleAr: string;
    ruleAr: string;
    ruleDe: string;
    exampleDe: string;
  };
  explanationAr?: string;
  positiveNoteAr?: string;
  wasHintUsed?: boolean;
  isGenerating?: boolean;
  /** The server never accepted this turn (network/timeout). The bubble stays in
   * the transcript for the retry affordance, but it is NOT a completed round:
   * the round counter and the debrief must not count it as spoken. */
  sendFailed?: boolean;
  timestamp: number;
}

export interface ContextualHint {
  german: string;
  arabic: string;
  /**
   * Which conversational move this option makes (answer / agree / disagree /
   * add_detail / ask_followup / clarify / express_uncertainty / deflect).
   * Absent on the single hint embedded in a conversation turn response.
   */
  intent?: string;
}

export type WritingTaskType = 'short_message' | 'appointment_request' | 'formal_email' | 'complaint';

export type WritingRubricDimension = 'task' | 'coherence' | 'grammar' | 'vocabulary';

export interface WritingMistake {
  /** The learner's exact words. */
  original: string;
  corrected: string;
  /** Short German rule name, e.g. "Akkusativ nach 'für'". */
  ruleDe: string;
  explanationAr: string;
}

/**
 * A graded written task. `percent` and the scores come from the worker, which
 * owns the rubric — the client only renders them, so a score shown to a learner
 * is never a number the app invented.
 */
export interface WritingFeedback {
  scores: Partial<Record<WritingRubricDimension, number>>;
  maxScore: number;
  percent: number;
  correctedDe: string;
  summaryAr: string;
  mistakes: WritingMistake[];
}

/** The skills that can currently be measured beyond the conversation itself. */
export type PracticeSkill = 'listening' | 'writing';

/**
 * One measured focus drill. The skills card may only show what was actually
 * recorded — an unmeasured skill stays empty rather than becoming a zero.
 */
export interface SkillPracticeEntity {
  id?: number;
  userId: string;
  skill: PracticeSkill;
  /** 0-100, the one shape both drills can honestly report. */
  score: number;
  at: number;
  refId?: string;
}

export interface TurnAiResponse {
  germanReply: string;
  arabicTranslation: string;
  hints?: ContextualHint[];
  /** Inviting Arabic question from Katzu to keep the learner chatting. */
  followupAr?: string;
  isCorrect?: boolean;
  mistakeSegment?: string;
  correctedSegment?: string;
  grammarRule?: string;
  /** Exact grammar row Guided Practice selected, when it was part of this episode. */
  grammarId?: string;
  /** Bounded, server-resolved details for the linked row; absent outside that episode. */
  grammarReference?: {
    id: string;
    titleAr: string;
    ruleAr: string;
    ruleDe: string;
    exampleDe: string;
  };
  explanationAr?: string;
  roastComment?: string;
  positiveNoteAr?: string;
  /**
   * The roleplay half of one ordinary conversation turn (cloudflare-roleplay.js).
   * One model call plays the persona; this is everything the screen needs from
   * it: progress, the learner's corrected sentence, and the next hint.
   */
  roleplay?: RoleplayTurn;
  /**
   * Which model actually answered, how long it took and which attempt it was.
   * The hidden debug label renders it; nothing else reads it.
   */
  aiMeta?: {
    model?: string | null;
    provider?: string | null;
    attempts?: number | null;
    elapsedMs?: number | null;
  };
}

/** The roleplay fields of a turn — the server already validated and bounded them. */
export interface RoleplayTurn {
  /** The learner's intended sentence, corrected; compared before the chip shows. */
  understoodDe: string;
  /** Short Arabic reason for the fix; empty when there is nothing to fix. */
  fixReasonAr: string;
  /** Objective ids this learner has finished, server-checked against the plan. */
  objectivesDone: string[];
  /** Every objective in the scenario plan — the header's denominator. */
  objectivesTotal: number;
  /** True only when every objective is done; the AI cannot close earlier. */
  close: boolean;
  /** One model answer the learner could give next, at their level. */
  hint: ContextualHint | null;
}

/**
 * Ask Katzu (V28 Stage 2A) — the German-only learning assistant.
 * One question in, one validated answer out: a short Arabic explanation, up to
 * three German examples with Arabic, and up to three short practice items the
 * client grades deterministically. `refusalAr` is set (and everything else empty)
 * when the question is unrelated to German.
 */
export type AskIntent = 'translate' | 'grammar' | 'word' | 'check_sentence' | 'official';
export type AskPracticeType = 'fill' | 'reorder' | 'translate';

export interface AskExample {
  de: string;
  ar: string;
}

export interface AskPracticeItem {
  type: AskPracticeType;
  /** Arabic instruction / prompt. */
  promptAr: string;
  /** German prompt: the gapped sentence (fill) or the scrambled words (reorder). */
  promptDe?: string;
  /** The one correct German answer the learner must produce. */
  answerDe: string;
  /**
   * Other German answers that are just as correct. A translation rarely has a
   * single right form, so the worker ships up to three accepted alternates and
   * the grader treats any of them as 'correct'.
   */
  acceptedDe?: string[];
}

export interface AskAnswer {
  inScope: boolean;
  refusalAr: string;
  intent: AskIntent | null;
  explanationAr: string;
  examples: AskExample[];
  practice: AskPracticeItem[];
  /** Whether the "not legal advice" notice must be shown. */
  legal: boolean;
}
