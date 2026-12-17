import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { useSpeechOutput } from '@/lib/speech/useSpeechOutput';
import { db } from '@/lib/db/katzuDb';
import { enrolMistake } from '@/lib/srs/store';
import { buildMemorySummary } from '@/lib/memory/summary';
import { listMemoryPatterns, rebuildMemoryPatterns } from '@/lib/memory/patterns';
import { rememberPersonalFact } from '@/lib/memory/personalFacts';
import { workerClient } from '@/lib/api/workerClient';
import { useVoiceCapture, voiceStartFailureMessageAr } from '@/lib/audio/useVoiceCapture';
import { triggerHaptic } from '@/lib/utils/haptics';
import { logError, logEvent } from '@/lib/utils/diagnostics';
import { track } from '@/lib/analytics/client';
import { isProEffective } from '@/lib/utils/subscription';
import { servedLevel } from '@/lib/entitlement/trial';
import { isEntitlementUnavailable, isEntitlementWall } from '@/lib/entitlement/codes';
import { levelSpecFor } from '@/lib/levels/levelSpec';
import { calculateIndependentAccuracy } from '@/features/report/metrics';
import { buildSessionDebrief, type SessionDebrief } from '@/lib/debrief/debrief';
import { scenarioTitle } from '@/lib/content/titles';
import { localDateKey, recalculateStreak } from '@/lib/utils/streak';
import { sessionXp } from '@/lib/progress/sessionXp';
import { creditXp, xpEarnedToday } from '@/lib/progress/dailyXp';
import { rankFor } from '@/lib/progress/ranks';
import { enqueueDailyEvent, sessionEventId } from '@/lib/progress/dailyAuthority';
import { markScenarioTaskDone } from '@/lib/daily/taskStore';
import { classifyTurnError, conversationReducer, initialConversationState, isTurnInFlight } from '@/lib/conversation/stateMachine';
import { BUSY_RETRY_DELAYS_SECONDS, isRetryableTransportFailure, retryDelayFor, sleep } from '@/lib/conversation/turnRecovery';
import { sanitizeHints } from '@/lib/conversation/hintSafety';
import { openerForLevel, storedOpenerGloss } from '@/lib/conversation/opener';
import { failureCauseOf, messageForCause, type TurnFailureCause } from '@/lib/conversation/failureCopy';
import { failedTurn, newDiagnosticId } from '@/lib/conversation/failedTurn';
import { aiDebugLabel, errorDebugLabel, isDebugLabelEnabled } from '@/lib/conversation/debugLabel';
import { reportDiagnosticId } from '@/lib/utils/diagnostics';
import { checkGerman, correctionNoteAr } from '@/lib/conversation/germanChecker';
import { chipCorrectionFor } from '@/lib/conversation/correctionChip';
import { sentenceMatchesHint } from '@/lib/conversation/hintMatch';
import { firstNameOf } from '@/lib/debrief/examCard';
import { lookupWord } from '@/lib/vocabulary/wordGloss';
import { logAiCallTotals, resetAiCallMeter } from '@/lib/ai/aiCallMeter';
import { sessionTurnCap } from '@/lib/conversation/turnPlan';
import { noHintMessage } from '@/lib/conversation/failureCopy';
import { useLanguage } from '@/lib/i18n/LanguageProvider';
import { translate } from '@/lib/i18n/strings';
import { MOCK_EXAM_LEVEL } from '@/lib/mockexam/constants';
import { MAX_FREE_SESSIONS_AR } from '@/lib/entitlement/trialCopy';
import type { OrbState } from '@/components/voice/KatzuOrb';
import type {
  ChatMessage,
  ContextualHint,
  CEFRLevel,
  VocabularyEntity,
  SessionEntity,
  SessionMode,
} from '@/types/models';

/**
 * Everything the live conversation screen thinks with (B4d mechanical split).
 *
 * Extracted verbatim from `LiveConversationScreen`: the conversation state
 * machine, the speech/voice hooks, the opener + hints loading, the turn send
 * path with its quota/retry/idempotency rules, the session finishing, and the
 * orb's derived state. Zero behaviour change — the screen was becoming a
 * 1,200-line file where the turn logic and the JSX guarded each other from
 * being read; the hook is the same code, ordered and documented, so the screen
 * can be read as a layout. Every value the JSX needs is on the returned object;
 * no state was renamed, re-timed or re-derived.
 */

export interface UseLiveConversationOptions {
  scenarioId: string;
  vocabularyContext?: string[];
  grammarId?: string;
  /**
   * The B1 mock, when this conversation IS a mock part.
   *
   * `grant` is the token `/mock/start` minted; without it the worker ignores the
   * whole part and answers as an ordinary conversation, so a broken or expired
   * grant degrades to practice rather than to an error. `openerDe` replaces the
   * scenario's opener with the examiner's own first line, which is what the
   * learner sees before speaking.
   */
  mockPart?: { grant: string; partIndex: number; openerDe: string; topicId: string };
  onBack: () => void;
  onCompleteSession: (sessionSummary: {
    scenarioId: string;
    scenarioTitle: string;
    cefrLevel: CEFRLevel;
    sentencesSpoken: number;
    accuracyPercent: number | null;
    durationSeconds: number;
    independentSentences: number;
    assistedSentences: number;
    mistakes: Array<{ original: string; corrected: string; grammarRule: string }>;
    /** Step 5: whether the session hit its full turn target (vs ended early). */
    completedNaturally: boolean;
    debrief: SessionDebrief;
    /** Present only when this session crossed a rank threshold. */
    rankUp?: { rankNameAr: string; rankNumber: number; totalRanks: number };
  }) => void;
}

/**
 * One roleplay turn: the worker itself gives up at ~9 s (two attempts), so the
 * client waits a little longer than that and then shows «أعد المحاولة» with the
 * learner's sentence still in the composer.
 */
const ROLEPLAY_TIMEOUT_MS = 13000;

/** The learner reads the transcript; keep it clear of the dock at every height. */
function orbSizeForViewport(): number {
  if (typeof window === 'undefined') return 148;
  const height = window.innerHeight || 800;
  const width = window.innerWidth || 400;
  // V29: the orb now lives in a compact control bar above the transcript, so it
  // is sized to be a clear target in that row — never big enough to push the
  // conversation into a sliver (measured: the old 116–168 px orb plus its label
  // and the suggestion pill made the dock 245 px of a 539 px viewport).
  //
  // V33: on the shortest supported phone (360×640) the header, the voice bar and
  // the composer together were squeezing the transcript just under its half-screen
  // floor once the voice bar got its comfort pass (measured: 309.7 px of 320).
  // The orb is the one piece of chrome that can give pixels back without hiding
  // any information, so below ~760 px of height it scales down smoothly (never
  // under 68 px — still a comfortable target) while taller phones keep the full
  // 0.13 sizing and their large, comfortable orb.
  const shrink = Math.min(1, Math.max(0, (760 - height) / 200));
  const factor = 0.13 - 0.035 * shrink;
  return Math.round(Math.min(120, Math.max(68, Math.min(height * factor, width * 0.3))));
}

export function useLiveConversation({
  scenarioId,
  vocabularyContext = [],
  grammarId,
  mockPart,
  onCompleteSession,
}: UseLiveConversationOptions) {
  const { t, uiLanguage } = useLanguage();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inputText, setInputText] = useState('');
  // One explicit conversation state machine owns every in-between state. The
  // derived values below are the only way the UI reads them, so a spinner can
  // never run beside an error card and two sends can never overlap.
  const [conversation, dispatch] = useReducer(conversationReducer, undefined, initialConversationState);
  const isGenerating = isTurnInFlight(conversation);
  /** Entering a chat with no connection: the composer is disabled, nothing queues. */
  const isOffline = conversation.status === 'offline';
  // The opener effect below starts a conversation, so it must re-run when the
  // PART changes and never merely because the parent re-rendered. Callers pass
  // `mockPart` as an inline literal (the mock re-creates it every render, and
  // its clock re-renders every second), so depending on the object identity
  // wiped the learner's turns once a second: the examiner's opener came back and
  // the part could never be finished. Depend on the fields that identify the
  // part instead.
  const mockGrant = mockPart?.grant;
  const mockPartIndex = mockPart?.partIndex;
  const mockOpenerDe = mockPart?.openerDe;
  const mockTopicId = mockPart?.topicId;
  const [showArabicTranslation, setShowArabicTranslation] = useState<Record<string, boolean>>({});
  // Global switch: every Katzu message shows its Arabic translation at once.
  // A per-message toggle still wins because an explicit override beats the global.
  const [showAllTranslations, setShowAllTranslations] = useState(false);
  const [currentHints, setCurrentHints] = useState<ContextualHint[]>([]);
  const [isHintRevealed, setIsHintRevealed] = useState(false);
  // The dock shows one suggestion by default; the other conversational moves
  // are one tap away rather than competing with the chat.
  const [isHintExpanded, setIsHintExpanded] = useState(false);
  // HINTS ARE AI ONLY (2026-11-10): the authored starter-phrase floor is gone.
  // A hint is the model's own sentence for this turn, or nothing plus a
  // «اطلب تلميحاً» button that makes one small AI call. No cached line is ever
  // offered as if the persona had suggested it.
  // Derived, never stored: the machine already has exactly one error.
  const conversationError = conversation.error;
  /**
   * The failed turn's one inline notice — never a persona bubble.
   *
   * `cause` chooses the sentence (failureCopy.ts), `secondsLeft` is the visible
   * countdown of the two automatic busy retries, and `diagnosticId` is the only
   * thing «أبلغ عن المشكلة» sends.
   */
  const [turnFailure, setTurnFailure] = useState<{
    cause: TurnFailureCause;
    message: string;
    diagnosticId?: string;
    /** «ERROR · reason» — rendered only when the hidden debug toggle is on. */
    debugLabel: string;
  } | null>(null);
  const [busySecondsLeft, setBusySecondsLeft] = useState<number | null>(null);
  /** How many of the two visible busy retries have already run. */
  const busyRetriesRef = useRef(0);
  /** Why the last AI hint request produced nothing (AI only, no starter floor). */
  const [hintFailure, setHintFailure] = useState<string | null>(null);
  /** The request worked and the scene had nothing to offer — not an error. */
  const [hintEmpty, setHintEmpty] = useState(false);
  /** Hidden Settings toggle, read once on mount; off by default. */
  const [showAiDebug] = useState(isDebugLabelEnabled);
  const micError =
    conversationError &&
    (conversationError.kind === 'mic_permission' || conversationError.kind === 'speech_recognition')
      ? conversationError.messageAr
      : null;
  const [isHintUsedForCurrentTurn, setIsHintUsedForCurrentTurn] = useState(false);
  const [paywall, setPaywall] = useState<{ isOpen: boolean; title: string; description: string }>({
    isOpen: false,
    title: '',
    description: '',
  });
  const [selectedWordForInsight, setSelectedWordForInsight] = useState<VocabularyEntity | null>(null);
  // True when the tapped word is outside the shipped content: the card says so
  // honestly and offers a retry, instead of the old "not in your scene" dead end.
  const [insightUnresolved, setInsightUnresolved] = useState(false);
  const lastClickedWordRef = useRef<string>('');
  /** The word a server lookup is in flight for, so a stale answer cannot land. */
  const pendingWordRef = useRef<string>('');
  const [startTime] = useState<number>(Date.now());
  const [sessionMode, setSessionMode] = useState<SessionMode | null>(null);
  const [sessionId] = useState<string>(() => `sess_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`);
  const [orbSize] = useState<number>(orbSizeForViewport);

  const scenario = useLiveQuery(() => db.scenarios.get(scenarioId));
  const user = useLiveQuery(() => db.users.get('current_user'));
  const isProUser = isProEffective(user);
  const vocabulary = useLiveQuery(() => db.vocabulary.toArray()) || [];
  const savedWords = useLiveQuery(() => db.saved_words.toArray()) || [];

  // Roleplay progress: the objective ids the server has confirmed done, and the
  // plan's total. The header shows done/total, and `isClosed` is the server's
  // `close` — the AI has said goodbye and the session may end after one more
  // learner turn (or the «إنهاء» button).
  const [objectiveState, setObjectiveState] = useState<{ done: string[]; total: number }>({ done: [], total: 0 });
  const [isClosed, setIsClosed] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  // V40: the sentence field is a textarea so it can grow to three lines, but
  // every caller only ever focuses it, so the element type is all that changed.
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  // Only follow the conversation when the learner is already at its end: yanking
  // someone who scrolled back to re-read a correction is the rudest thing a chat
  // can do.
  const stickToBottomRef = useRef(true);
  /** Until this timestamp, scroll events are the app's own, not the learner's. */
  const programmaticScrollUntilRef = useRef(0);
  const [currentLevel, setCurrentLevel] = useState<CEFRLevel>(servedLevel(user?.cefrLevel, isProUser));
  // LEVEL-SPEC.md Arabic support: the spec sets the INITIAL visibility per level
  // (A0 always, A1 default-on, A2 on tap, B1+ hidden). It runs when the episode's
  // level is set and re-runs if the level changes (e.g. a mid-session upgrade);
  // the learner's manual toggle always wins afterwards — "hidden by default"
  // never means "removed".
  const arabicDefaultForLevel = levelSpecFor(currentLevel).arabicSupport;
  const appliedLevelRef = useRef<CEFRLevel | null>(null);
  useEffect(() => {
    if (appliedLevelRef.current === currentLevel) return;
    appliedLevelRef.current = currentLevel;
    // 2026-11-19: 'default' (A1) used to mean "every reply opens with its Arabic
    // under it", and a 5-turn A1 session was two languages stacked on every
    // bubble — the learner read the Arabic first and never had to decode the
    // German. The spec still says Arabic is available by default at A1; the
    // opener is where it is now applied automatically (the transcript forces it
    // on the first message), and later replies are one tap away. A0 keeps the
    // full always-on support it was written for.
    setShowAllTranslations(arabicDefaultForLevel === 'always');
  }, [arabicDefaultForLevel, currentLevel]);
  const isSessionCompleted = conversation.status === 'completed';
  const firstIndependentTrackedRef = useRef(false);
  // A5: how long it takes from the scenario opening to the learner's first
  // accepted sentence. The number that says whether speaking is easy to start
  // or a wall — a screen can be "opened" and still produce nothing.
  const sessionOpenedAtRef = useRef(0);
  const firstTurnTrackedRef = useRef(false);
  const inFlightRef = useRef(false);

  // Sync the episode's level once the learner row is loaded, and again if they
  // upgrade mid-session — Pro unlocks the level the placement measured, and the
  // conversation should follow without a reload.
  useEffect(() => {
    setCurrentLevel(servedLevel(user?.cefrLevel, isProUser));
  }, [user?.cefrLevel, isProUser]);

  // A mock part is a B1 exam whatever the learner was placed at: the chip, the
  // turn pacing and the request must all agree with the level the worker forces,
  // or the learner is told A1 and examined at B1.
  const effectiveLevel = mockPart ? MOCK_EXAM_LEVEL : currentLevel;

  // Turn pacing comes from the explicit, tested rule in turnPlan.ts — the screen
  // does not decide session length. It is now a SAFETY CAP only: the session
  // ends when the objectives are done and the persona has said goodbye, and this
  // cap is the calm stop for a conversation that never gets there.
  const targetTurns = sessionTurnCap(effectiveLevel);
  // REAL mode (V28 Stage 1D): the same conversation with no help — no hints, no
  // translation, no live correction. The turn call is unchanged and still returns
  // the evaluation, so the end-of-session report is built from it.
  const realMode = sessionMode === 'real';
  const userTurnsCount = messages.filter((m) => m.sender === 'USER' && !m.sendFailed).length;

  /**
   * The bubble being spoken, and the word of it that is being said.
   *
   * Katzu's reply is spoken automatically (below), so this is what turns the voice
   * into something the learner can follow with their eyes: the engine reports a
   * character position per word, and the transcript marks the word it is on.
   */
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  // The level sets the base speaking speed (LEVEL-SPEC.md); a learner's own
  // speed preference still wins — the spec default is a starting point, not a
  // cage, and it must never make speech *faster* than their own setting.
  const { speak, stop: stopSpeaking, activeCharIndex, hasGermanVoice } = useSpeechOutput({
    speed: Math.min(user?.speechSpeed || 1.0, levelSpecFor(currentLevel).speakingSpeed),
    onEnd: () => setSpeakingId(null),
  });

  /**
   * Speaking. `useVoiceCapture` owns the microphone (one acquisition for both the
   * orb's amplitude and the recording) and the worker transcribes the result —
   * see the hook for why the browser's own speech recogniser is gone.
   */
  const voice = useVoiceCapture({
    language: uiLanguage,
    onTranscript: (text) => {
      // A turn in flight already carries the learner's sentence; a late
      // transcription must not overwrite the box they are watching.
      if (inFlightRef.current) return;
      setInputText(text);
      dispatch({ type: 'transcribe_ok' });
      // The recognised sentence is deliberately NOT auto-sent. The learner sees
      // what was heard before it becomes their turn: a mis-heard sentence that
      // auto-submits would be graded as their mistake, saved as their mistake and
      // scheduled for review — the app would be measuring something they never
      // said. One tap on أرسل is the price of honest memory.
      inputRef.current?.focus();
    },
    onFailure: (failure, messageAr) => {
      dispatch({
        type: failure === 'denied' ? 'mic_denied' : 'speech_failed',
        messageAr,
      });
    },
  });

  const characterNameAr = (scenario ? scenarioTitle(scenario, uiLanguage) : '') || t('conv.characterFallback');

  // The words the app can actually explain. Everything else is plain text: a
  // transcript where every word looks tappable but most taps do nothing teaches
  // the learner to stop tapping.
  const knownWords = useMemo(
    () => new Set(vocabulary.map((entry) => entry.german.replace(/[^a-zA-ZäöüÄÖÜß]/g, '').toLowerCase())),
    [vocabulary],
  );

  /**
   * The orb's state is derived from the conversation machine — never from a
   * second set of booleans that could disagree with it. Quota and offline come
   * first because they are terminal for the turn, not transient.
   */
  const orbState: OrbState =
    conversation.status === 'quota_exhausted'
      ? 'quota'
      : conversation.status === 'offline'
        ? 'offline'
        : conversation.status === 'retryable_error'
          ? 'error'
          : conversation.status === 'generating_reply'
            ? 'replying'
            : conversation.status === 'evaluating'
              ? 'evaluating'
              : conversation.status === 'transcribing'
                ? 'transcribing'
                : conversation.status === 'recording'
                  ? 'listening'
                  : 'idle';

  // The recorder is the truth about the microphone, including the stops the app
  // decides on its own (silence, no speech, the twenty-second ceiling).
  useEffect(() => {
    if (conversation.status === 'recording' && !voice.isRecording) {
      dispatch({ type: 'stop_recording' });
    }
  }, [voice.isRecording, conversation.status]);

  // The `earned` tone (the --kz-magenta violet) is reserved for a turn the learner
  // actually got right — the last evaluation produced no correction. It is never
  // the resting colour. V31: named by role, not by an old hue name, so nobody
  // reads "magenta" here and paints a pink that is no longer in the palette.
  const lastEvaluation = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.sender === 'KATZU' && message.id !== 'msg_initial') return message;
    }
    return undefined;
  }, [messages]);
  const orbTone: 'lavender' | 'earned' =
    conversation.status === 'showing_feedback' && lastEvaluation && !lastEvaluation.hasCorrection
      ? 'earned'
      : 'lavender';

  const orbLabelAr = !voice.isSupported
    ? t('conv.voiceUnavailable')
    : voice.isRecording
      ? t('conv.stopRecording')
      : conversation.status === 'transcribing'
        ? t('conv.transcribingShort')
        : conversation.status === 'evaluating' || conversation.status === 'generating_reply'
          ? t('conv.katzuWorking')
          : conversation.status === 'quota_exhausted'
            ? t('conv.quotaExhausted')
            : conversation.status === 'offline'
              ? t('conv.noConnection')
              : t('conv.startSpeaking');

  /**
   * Tap the orb to speak. The typed path is never closed by a failure: a denied
   * microphone raises the machine's mic_denied state, which keeps the learner's
   * existing text and points them at the input box.
   */
  const handleOrbPress = useCallback(async () => {
    dispatch({ type: 'dismiss_error' });
    // Never talk over the learner: the moment they take the microphone, Katzu
    // stops speaking (and the highlight goes with it).
    stopSpeaking();
    if (voice.isRecording) {
      voice.stop();
      return;
    }
    const failure = await voice.start();
    if (failure) {
      // One wording for every screen (see `voiceStartFailureMessageAr`): the same
      // denied tap must not read differently in the conversation and in practice.
      dispatch({
        type: failure === 'denied' ? 'mic_denied' : 'speech_failed',
        messageAr: voiceStartFailureMessageAr(failure, uiLanguage),
      });
      return;
    }
    dispatch({ type: 'start_recording' });
  }, [voice]);

  /** The always-present escape hatch: stop the microphone and type instead. */
  const handleTypeInstead = useCallback(() => {
    if (voice.isRecording) voice.stop();
    dispatch({ type: 'dismiss_error' });
    inputRef.current?.focus();
  }, [voice]);

  const handleToggleTranslation = useCallback((messageId: string) => {
    setShowArabicTranslation((prev) => ({ ...prev, [messageId]: !prev[messageId] }));
  }, []);

  // Connectivity is part of the conversation state, not a separate banner: a
  // turn that cannot be sent must say so where the learner sent it from.
  useEffect(() => {
    const onOffline = () => dispatch({ type: 'going_offline' });
    const onOnline = () => dispatch({ type: 'back_online' });
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    // ENTERING OFFLINE: the events only fire on a CHANGE, so a conversation
    // opened with no connection used to look online until the first send failed.
    // The shipped opener and its shipped translation still show (they are data);
    // the composer is disabled and offers a re-check.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      dispatch({ type: 'going_offline' });
    }
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, []);

  /** The offline notice's button: re-ask the browser, then say the truth. */
  const recheckConnection = useCallback(() => {
    const online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    dispatch({ type: online ? 'back_online' : 'going_offline' });
    if (online) inputRef.current?.focus();
  }, []);

  // Backgrounding the tab mid-turn must not lose the turn: a browser that kills
  // the request fires the failure path, which keeps the learner's sentence.
  useEffect(() => {
    const onVisibility = () =>
      dispatch({ type: document.visibilityState === 'hidden' ? 'backgrounded' : 'foregrounded' });
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  /**
   * Scrolls the transcript to its newest message, and marks the scroll as ours.
   *
   * A programmatic scroll fires the same `scroll` events a finger does, and the
   * handler below reads those events to decide whether the learner still wants to
   * follow the conversation — so without this window the app's own scroll to the
   * bottom was read as the learner scrolling away, and the transcript stopped
   * following after the first reply. Measured in `e2e/conversationLayout.spec.ts`:
   * message boxes ended up under the dock, which is the bug the layout pass fixed.
   */
  const scrollTranscriptToBottom = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    programmaticScrollUntilRef.current = Date.now() + 400;
    stickToBottomRef.current = true;
    // Instant on purpose. A smooth scroll animates towards the height the content
    // had when it was measured, and a reply that reflows or gains its translation
    // mid-animation leaves the newest message short of the view — measured 169 px
    // short in `e2e/conversationLayout.spec.ts`, which is a whole message hidden
    // under the dock. Following the conversation is worth more than the glide.
    element.scrollTop = element.scrollHeight;
  }, []);

  // The transcript scrolls inside its own region, so a new message can never push
  // the dock off-screen and the dock can never cover a message. Every source of
  // new height is a dependency: a reply, its translation arriving a moment later,
  // and the two translation toggles.
  useEffect(() => {
    if (!stickToBottomRef.current) return;
    scrollTranscriptToBottom();
  }, [messages, isGenerating, showAllTranslations, showArabicTranslation, scrollTranscriptToBottom]);

  const handleTranscriptScroll = useCallback(() => {
    // Inside the window, this event is the app's own scroll, not the learner's.
    if (Date.now() < programmaticScrollUntilRef.current) return;
    const element = scrollRef.current;
    if (!element) return;
    stickToBottomRef.current =
      element.scrollHeight - element.scrollTop - element.clientHeight < 80;
  }, []);

  /**
   * When the transcript region resizes, keep the learner on the newest message.
   *
   * The dock changes height while a conversation is running: the suggestion panel
   * opens, a microphone warning appears, and on a phone the keyboard takes half the
   * screen. Each of those makes the transcript shorter, which used to leave the
   * message the learner was reading cut off at the new edge until they scrolled.
   *
   * "Was the bottom visible" is answered from the *previous* height, because the
   * resize itself is what makes the current metrics say no: reading them after the
   * fact cannot tell "the learner scrolled up" from "the dock grew".
   */
  useEffect(() => {
    const element = scrollRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    let previousHeight = element.clientHeight;
    const observer = new ResizeObserver(() => {
      const wasAtBottom = element.scrollTop + previousHeight >= element.scrollHeight - 80;
      previousHeight = element.clientHeight;
      if (wasAtBottom) scrollTranscriptToBottom();
    });
    observer.observe(element);
    return () => observer.disconnect();
    // `sessionMode` is the dependency that matters: before a mode is chosen the
    // screen renders the chooser, the transcript does not exist yet, and an effect
    // that only watched a stable callback would never attach the observer at all.
  }, [scrollTranscriptToBottom, sessionMode]);


  /**
   * The opener is the one Katzu message no AI call produces, so its Arabic is
   * fetched on its own. The first attempt can race the session-token exchange at
   * mount, hence one retry; after that the failure is shown honestly with a way
   * back, instead of a bubble that silently cannot be translated.
   */
  /**
   * V30: the opener's Arabic is static data, full stop.
   *
   * Root cause of the «تعذرت الترجمة» card (V30 diagnosis): the gloss lived
   * behind `/ai/translate`, which answers 503 with no provider key configured —
   * and even with keys it was one AI call per conversation opened, before the
   * learner had said anything. Every opener of every scenario now ships with its
   * Arabic (`openerGlosses.generated.ts`), so this is a synchronous map read: no
   * request, no spinner, no quota, and it works offline through the service
   * worker. A text with no shipped gloss (an old retired string) reports its own
   * honest state; it never calls the model.
   */
  const requestOpenerTranslation = useCallback(
    (messageId: string, germanText: string) => {
      // The gloss ships in the learner's own UI language, so an English or
      // Indonesian reader never gets Arabic behind «translate».
      const stored = storedOpenerGloss(germanText, uiLanguage);
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== messageId) return m;
          return stored
            ? { ...m, arabicTranslation: stored, translationState: undefined }
            : { ...m, translationState: 'unavailable' as const };
        }),
      );
      if (!stored) logError('opener/gloss', `No shipped ${uiLanguage} gloss for this opener text`);
    },
    [uiLanguage],
  );

  useEffect(() => {
    if (!scenario || !sessionMode) return;

    // One level→opener rule, shared with the story screen's logic (tested in
    // openerForLevel): the same sentence the learner saw when the episode opened.
    // The shipped opener is data — no AI call — and its Arabic is a map read.
    // A mock part overrides it: the examiner opens the part, not the scenario.
    const initialMsgText = mockOpenerDe || openerForLevel(scenario, effectiveLevel);
    const germanText = initialMsgText || 'Hallo! Wie kann ich Ihnen helfen?';
    // A shipped gloss lands on the first render: no loading flash, no request.
    // An opener with no shipped gloss (a retired or truly dynamic string) keeps
    // the loading state briefly and gets exactly one automatic retry before the
    // honest «تعذرت الترجمة» state — never a dead end on first sight. A script
    // opener carries its own Arabic, so no lookup is needed.
    const storedGloss = storedOpenerGloss(germanText, uiLanguage);

    const welcomeMsg: ChatMessage = {
      id: 'msg_initial',
      sender: 'KATZU',
      germanText,
      // No placeholder translation: the scenario title is a TOPIC, not a
      // translation of the opener, and showing it made the first bubble of every
      // conversation say something the German never said.
      ...(storedGloss
        ? { arabicTranslation: storedGloss }
        : { translationState: 'pending' as const }),
      timestamp: Date.now(),
    };

    let autoRetryTimer: ReturnType<typeof setTimeout> | null = null;
    if (!storedGloss) {
      autoRetryTimer = setTimeout(() => {
        requestOpenerTranslation(welcomeMsg.id, welcomeMsg.germanText);
      }, 450);
    }

    setMessages([welcomeMsg]);
    dispatch({ type: 'reset' });
    // The reset must not pretend we are online: the opener and its shipped
    // Arabic still show, but the composer stays disabled until a connection.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      dispatch({ type: 'going_offline' });
    }
    setObjectiveState({ done: [], total: 0 });
    setIsClosed(false);
    setCurrentHints([]);
    sessionOpenedAtRef.current = Date.now();
    firstTurnTrackedRef.current = false;
    resetAiCallMeter();
    track('conversation_started', { scenarioId, kind: sessionMode });

    return () => {
      if (autoRetryTimer) clearTimeout(autoRetryTimer);
    };
  }, [
    scenario,
    scenarioId,
    effectiveLevel,
    sessionMode,
    mockGrant,
    mockPartIndex,
    mockOpenerDe,
    mockTopicId,
    uiLanguage,
    requestOpenerTranslation,
  ]);

  // Handle German word click for insight.
  //
  // V29: every tapped word opens the sheet. It used to open only when the word was
  // an exact match in the loaded topic vocabulary, so an unknown word — exactly the
  // word a struggling learner taps — did nothing at all, which reads as a broken
  // app. An unmatched word now gets an honest, non-AI card (no quota spent): the
  // word itself, its pronunciation, and where to take it next. Saving is disabled
  // for it, because it has no content row to remember.
  const insightForWord = useCallback(
    (cleaned: string): VocabularyEntity | null => {
      // A content row wins: it is the word the scenario teaches, and it can be
      // saved to the vocabulary.
      const found = vocabulary.find(
        (v) => v.german.toLowerCase() === cleaned.toLowerCase() || (v.article && `${v.article} ${v.german}`.toLowerCase() === cleaned.toLowerCase()),
      );
      if (found) return found;
      // Otherwise the shipped glossary answers — lemma, Arabic meaning, part of
      // speech and level for every word in every opener, resolved offline.
      // Meaning in the learner's own language: the glossary ships all three, so
      // the card is readable whether the app is set to Arabic, English or
      // Indonesian. Only the slot that matches the UI language is filled.
      const gloss = lookupWord(cleaned, uiLanguage);
      if (!gloss) return null;
      return {
        id: 0,
        german: gloss.german,
        article: '',
        plural: '',
        translation_ar: uiLanguage === 'ar' ? gloss.meaning : '',
        translation_en: uiLanguage === 'en' ? gloss.meaning : '',
        translation_id: uiLanguage === 'id' ? gloss.meaning : '',
        example_de: '',
        example_ar: '',
        part_of_speech: gloss.pos,
        level: gloss.level as CEFRLevel,
        topic: '',
      };
    },
    [vocabulary, uiLanguage],
  );

  /**
   * The card's last resort: ONE server-side lookup per lemma (cached fleet-wide and
   * on this device). Fired only when the shipped glossary has nothing, so the
   * common tap never touches the network and never spends a model call.
   */
  const lookUpRemotely = useCallback(
    (cleaned: string) => {
      pendingWordRef.current = cleaned;
      void workerClient
        .lookupLexeme(cleaned, effectiveLevel)
        .then((res) => {
          // A slower answer for a word the learner has already moved past must not
          // overwrite the card they are reading now.
          if (pendingWordRef.current !== cleaned || !res.ok) return;
          pendingWordRef.current = '';
          setSelectedWordForInsight({
            id: 0,
            german: res.lemma || cleaned,
            article: '',
            plural: '',
            // `res.ar` is the server's field name; the answer is already written
            // in the learner's UI language.
            translation_ar: uiLanguage === 'ar' ? res.ar : '',
            translation_en: uiLanguage === 'en' ? res.ar : '',
            translation_id: uiLanguage === 'id' ? res.ar : '',
            example_de: '',
            example_ar: '',
            part_of_speech: res.pos,
            level: (res.level as CEFRLevel) || effectiveLevel,
            topic: '',
          });
          setInsightUnresolved(false);
        })
        .catch(() => {
          /* the honest retry card stays — nothing was invented */
        });
    },
    [effectiveLevel],
  );

  const handleWordClick = useCallback(
    (wordRaw: string) => {
      const cleaned = wordRaw.replace(/[^a-zA-ZäöüÄÖÜß]/g, '');
      if (!cleaned) return;
      const insight = insightForWord(cleaned);
      lastClickedWordRef.current = cleaned;
      setInsightUnresolved(!insight);
      setSelectedWordForInsight(
        insight ?? {
          id: 0,
          german: cleaned,
          article: '',
          plural: '',
          translation_ar: '',
          translation_en: '',
          example_de: '',
          example_ar: '',
          part_of_speech: '',
          level: effectiveLevel,
          topic: '',
        },
      );
      // Not in the shipped data: ask the server once per lemma (it caches), and
      // keep the honest retry card visible until an answer actually arrives.
      if (!insight) lookUpRemotely(cleaned);
    },
    [insightForWord, effectiveLevel, lookUpRemotely],
  );

  /** The card's retry: re-runs the same resolution, then the server lookup again. */
  const retryWordLookup = useCallback(() => {
    const cleaned = lastClickedWordRef.current;
    if (!cleaned) return;
    const insight = insightForWord(cleaned);
    setInsightUnresolved(!insight);
    setSelectedWordForInsight((prev) =>
      insight ?? (prev ? { ...prev } : prev),
    );
    if (!insight) lookUpRemotely(cleaned);
  }, [insightForWord, lookUpRemotely]);

  // Toggle saving word in insight sheet
  const handleToggleSaveWord = async (wordId: number) => {
    // The synthetic "not in your content yet" card has no row to save.
    if (!wordId) return;
    const exists = savedWords.some((sw) => sw.wordId === wordId);
    if (exists) {
      await db.saved_words.delete(wordId);
    } else {
      await db.saved_words.put({ wordId, savedAt: Date.now() });
    }
  };

  const handleSpeak = useCallback(
    (message: ChatMessage) => {
      setSpeakingId(message.id);
      speak(message.germanText);
    },
    [speak],
  );

  // The slow replay: the same sentence at a learner's pace, for the moment a
  // bubble was too fast to follow. It reuses the existing speak path (which
  // already accepts a rate) — no change to the speech engine itself.
  const handleSlowSpeak = useCallback(
    (message: ChatMessage) => {
      setSpeakingId(message.id);
      speak(message.germanText, 0.6);
    },
    [speak],
  );

  /**
   * A hint is heard, never inserted: the dock's «سمّعني» / «ببطء» reach the same
   * speech engine without touching the composer or sending anything.
   */
  const speakText = useCallback(
    (text: string, rate?: number) => {
      speak(text, rate);
    },
    [speak],
  );

  // Rule 5: Exactly ONE /ai/turn call per user turn. The state machine refuses
  // a submit while a turn is in flight and the ref closes the window before the
  // next render, so a double-tap cannot buy two calls (and two units of quota)
  // for one sentence.
  const handleSendMessage = async (textToSend?: string) => {
    const text = (textToSend || inputText).trim();
    if (!text || inFlightRef.current) return;
    // OFFLINE: there is no queue and no cached answer. The composer keeps the
    // sentence; the dock says why nothing can be sent and offers a re-check.
    if (isOffline) return;
    inFlightRef.current = true;
    dispatch({ type: 'submit', text, turnId: Date.now() });
    await sendTurn(text);
  };

  const sendTurn = async (text: string) => {
    setInputText('');
    if (voice.isRecording) voice.stop();

    // The deterministic corrector still runs on EVERY turn: it is the report's
    // own evidence and the mistake bank's source. It no longer decides what the
    // reply bubble says — the model reads the learner's intended sentence.
    const localCheck = checkGerman(text, effectiveLevel);

    const wasHintUsed = isHintUsedForCurrentTurn;
    // Typing the offered sentence (personal blanks filled) counts as «بتلميح»,
    // even though the hint dock never inserts text for the learner.
    const activeHintGerman = visibleHints[0]?.german;
    const matchesVisibleHint = activeHintGerman
      ? sentenceMatchesHint(text, activeHintGerman)
      : false;
    const usedHintForThisTurn = wasHintUsed || matchesVisibleHint;
    setIsHintUsedForCurrentTurn(false);

    // The persona has already said goodbye: this line is the learner's farewell,
    // so it closes the session with no further model call.
    if (isClosed) {
      const farewell: ChatMessage = {
        id: `usr_${Date.now()}`,
        sender: 'USER',
        germanText: text,
        wasHintUsed: usedHintForThisTurn,
        timestamp: Date.now(),
      };
      const finalMessages = [...messages, farewell];
      setMessages(finalMessages);
      dispatch({ type: 'complete' });
      triggerHaptic('success');
      void finishSession(finalMessages, true);
      return;
    }

    const userMsg: ChatMessage = {
      id: `usr_${Date.now()}`,
      sender: 'USER',
      germanText: text,
      wasHintUsed: usedHintForThisTurn,
      timestamp: Date.now(),
    };

    const newMessages = [...messages, userMsg];
    setMessages(newMessages);

    // ONE call per learner turn. The server owns the persona plan, the objective
    // flags and the closing rule; the client sends only its sentence, the
    // finished ids the header already shows, and the last turns.
    //
    // A busy worker (429), a timeout or a 5xx is retried here, silently, with a
    // short backoff: the learner sees the spinner a moment longer instead of an
    // error for something that is not their fault. The bubble and the turn
    // count do not change between attempts because the sentence is sent once
    // logically.
    const requestTurn = async () => {
      const payload: Parameters<typeof workerClient.sendTurn>[0] = {
        scenarioId,
        scenarioTitle: scenario?.title_de || '',
        vocabularyContext,
        grammarId,
        userMessage: text,
        history: messages.map((m) => ({
          sender: m.sender === 'USER' ? 'user' : 'model',
          text: m.germanText,
        })),
        cefrLevel: effectiveLevel,
        mode: sessionMode === 'real' ? 'extended' : 'roleplay',
        sessionId,
        objectivesDone: objectiveState.done,
        turnIndex: userTurnsCount,
        timeoutMs: ROLEPLAY_TIMEOUT_MS,
        // Present only inside a mock part; the worker ignores both without a
        // grant that verifies for this account.
        ...(mockPart
          ? { mockGrant: mockPart.grant, mockPart: mockPart.partIndex, mockTopic: mockPart.topicId }
          : {}),
      };
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await workerClient.sendTurn(payload);
        } catch (error) {
          const delay = retryDelayFor(attempt);
          if (delay === null || !isRetryableTransportFailure(error)) throw error;
          logEvent('ai/turn', `Transient failure ${(error as { code?: string })?.code || 'UNKNOWN'} — retrying in ${delay}ms`);
          await sleep(delay);
        }
      }
    };

    try {
      const res = await requestTurn();

      const roleplay = res.roleplay;
      if (!roleplay) {
        const error: any = new Error(t('conv.turnInvalid'));
        error.code = 'INVALID_AI_RESPONSE';
        throw error;
      }

      // The chip shows the learner's own sentence, corrected — and only when the
      // model really fixed it (not for case or punctuation, not for a rewrite).
      const chip = chipCorrectionFor(text, roleplay.understoodDe, roleplay.fixReasonAr);
      const localErrors = localCheck.errors;
      const hasCorrection = !!chip;

      const katzuReply: ChatMessage = {
        id: `ktz_${Date.now()}`,
        sender: 'KATZU',
        germanText: res.germanReply,
        arabicTranslation: res.arabicTranslation,
        hasCorrection,
        originalMistake: chip?.original,
        correctedGerman: chip?.corrected,
        correctedSentence: chip?.corrected,
        explanationAr: chip?.reasonAr || undefined,
        positiveNoteAr: hasCorrection ? correctionNoteAr(localErrors.length || 1, uiLanguage) : t('conv.wellDone'),
        // Kept for the report and the mistake bank only — never rendered as a
        // second card: the corrector is the honest, repeatable measure.
        ...(localErrors.length > 0
          ? {
              localErrorCount: localErrors.length,
              localOriginal: text,
              localCorrected: localCheck.corrected,
              localRule: localErrors[0]?.label || t('conv.grammarRuleFallback'),
            }
          : {}),
        // Hidden Settings toggle, off by default.
        ...(aiDebugLabel(res.aiMeta) ? { aiDebug: aiDebugLabel(res.aiMeta) } : {}),
        timestamp: Date.now(),
      };

      const updatedHistory = [...newMessages, katzuReply];
      setMessages(updatedHistory);
      dispatch({ type: 'turn_ok' });
      // A successful turn is the only thing that clears a failure notice.
      setTurnFailure(null);
      setBusySecondsLeft(null);
      busyRetriesRef.current = 0;

      setObjectiveState({ done: roleplay.objectivesDone, total: roleplay.objectivesTotal });

      // A5: the first ACCEPTED turn, whether or not it needed a hint — the
      // seconds from opening the scenario to actually speaking German.
      if (!firstTurnTrackedRef.current) {
        firstTurnTrackedRef.current = true;
        const elapsedSeconds = Math.max(
          0,
          Math.round((Date.now() - (sessionOpenedAtRef.current || Date.now())) / 1000),
        );
        track('time_to_first_turn', { scenarioId, kind: sessionMode ?? undefined, count: elapsedSeconds });
      }

      // The first sentence produced without a hint is the product's real "you
      // can speak" moment, and the funnel needs to know it happened.
      if (!usedHintForThisTurn && !firstIndependentTrackedRef.current) {
        firstIndependentTrackedRef.current = true;
        track('first_independent_turn', { scenarioId, count: 1 });
      }

      setSpeakingId(katzuReply.id);
      speak(res.germanReply);

      // The deterministic correction still becomes a review item, even when the
      // chip stayed closed because the learner's meaning was clear.
      if (localErrors.length > 0 && localCheck.corrected) {
        const mistake = {
          userId: 'current_user',
          scenarioId,
          original: text,
          corrected: localCheck.corrected,
          grammarRule: localErrors[0]?.label || t('conv.grammarRuleFallback'),
          timestamp: Date.now(),
          wasHintUsed: usedHintForThisTurn,
        };
        const mistakeId = await db.mistakes.put(mistake);
        await enrolMistake({ ...mistake, id: mistakeId });
      }

      // The dock shows the model's own next sentence (one answer, at this level),
      // after the deterministic safety pass: one German line, no meta label, and
      // personal facts reduced to blanks.
      setCurrentHints(sanitizeHints(roleplay.hint ? [roleplay.hint] : [], effectiveLevel));
      setIsHintRevealed(false);
      setIsHintExpanded(false);

      // Closing: the server only sets close when EVERY objective is done, so the
      // AI cannot end earlier. The learner still gets the last word — their
      // farewell reply, or the «إنهاء» button in the dock.
      if (roleplay.close) {
        setIsClosed(true);
      } else if (userTurnsCount + 1 >= targetTurns) {
        // The calm safety stop: a conversation that never reached its objectives
        // still ends honestly rather than running forever.
        dispatch({ type: 'complete' });
        triggerHaptic('success');
        setTimeout(() => {
          void finishSession(updatedHistory, false);
        }, 3200);
      }
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string };
      if (isEntitlementWall(err?.code)) {
        // Server-side entitlement rejection (level lock, or the three free
        // conversations spent) — show the Katzu paywall instead of a dead error
        // in the chat, and mark the quota state so a retry cannot burn the
        // learner's remaining allowance.
        dispatch({ type: 'quota_exhausted', messageAr: err?.message });
        setPaywall({
          isOpen: true,
          title:
            err?.code === 'FREE_QUOTA_EXHAUSTED'
              ? t('conv.paywall.quotaTitle', { sessions: MAX_FREE_SESSIONS_AR })
              : t('conv.paywall.levelTitle'),
          description: err?.message || t('conv.paywall.body'),
        });
        if (err?.code === 'FREE_QUOTA_EXHAUSTED') {
          track('free_session_exhausted', { kind: 'trial', state: 'wall' });
        }
      } else {
        // A reply the server could not produce is NOT a turn. The sentence goes
        // back into the composer untouched, the optimistic bubble disappears
        // (one copy of the text, never a duplicate), the round is not counted,
        // and the notice says why — in the only three sentences that exist.
        const cause = failureCauseOf(err);
        const restored = failedTurn({ messages, userMessageId: userMsg.id, text });
        setMessages(restored.messages);
        setInputText(restored.inputText);
        setIsHintUsedForCurrentTurn(false);
        dispatch({
          type: 'turn_failed',
          error: {
            ...classifyTurnError(e),
            messageAr: messageForCause(cause, uiLanguage),
            draftRestored: true,
          },
        });
        logError('ai/turn', `Turn failed (${err?.code || 'UNKNOWN'}): ${cause}`);
        const debugLabel = errorDebugLabel(err?.code || cause);
        // A busy service gets two more tries, visibly counted down; after that
        // the retry button is the learner's. Every other cause shows the line
        // and the button straight away.
        const delaySeconds = cause === 'busy' ? BUSY_RETRY_DELAYS_SECONDS[busyRetriesRef.current] : undefined;
        if (delaySeconds !== undefined) {
          busyRetriesRef.current += 1;
          setTurnFailure({ cause, message: messageForCause(cause), debugLabel });
          await autoRetryBusy(text, delaySeconds);
          return;
        }
        setTurnFailure({
          cause,
          message: messageForCause(cause),
          debugLabel,
          ...(cause === 'other' ? { diagnosticId: newDiagnosticId() } : {}),
        });
      }
    } finally {
      inFlightRef.current = false;
    }
  };

  /** The visible countdown before an automatic busy retry, then the retry itself. */
  const autoRetryBusy = async (text: string, seconds: number) => {
    for (let left = seconds; left > 0; left -= 1) {
      setBusySecondsLeft(left);
      await sleep(1000);
    }
    setBusySecondsLeft(null);
    dispatch({ type: 'retry' });
    await sendTurn(text);
  };

  /** «أبلغ عن المشكلة»: sends the diagnostic id and nothing else — no text. */
  const reportProblem = () => {
    if (!turnFailure?.diagnosticId) return;
    reportDiagnosticId(turnFailure.diagnosticId);
    logEvent('ai/turn', 'failure reported (diagnostic id only)');
  };

  const retryFailedTurn = () => {
    const failedText = conversation.pendingText;
    if (!failedText || inFlightRef.current) return;
    // Remove the failed copy of the sentence so the transcript has exactly one
    // copy. A restored draft has no bubble at all, so match only a failed one —
    // never an older, accepted sentence that happens to read the same.
    setMessages((prev) => {
      const idx = prev.findIndex((m) => m.sendFailed && m.germanText === failedText);
      if (idx === -1) return prev;
      return [...prev.slice(0, idx), ...prev.slice(idx + 1)];
    });
    inFlightRef.current = true;
    setTurnFailure(null);
    setBusySecondsLeft(null);
    busyRetriesRef.current = 0;
    dispatch({ type: 'retry' });
    void sendTurn(failedText);
  };

  const handleUseHint = (hint: ContextualHint) => {
    setInputText(hint.german);
    setIsHintUsedForCurrentTurn(true);
    dispatch({ type: 'dismiss_error' });
    triggerHaptic('light');
    inputRef.current?.focus();
  };

  // The suggestion the learner sees is the ONE the model wrote for the question
  // it just asked (at this level, with ___ for personal facts). There is no
  // authored floor and no answer bank: before the first reply there is nothing
  // to answer, and after it the sentence that belongs to THIS turn is the one
  // the turn produced. When the turn carries no valid hint, the dock offers
  // «اطلب تلميحاً» — one small AI call — instead of a stored line.
  const lastAssistantGerman = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.sender === 'KATZU') return message.germanText;
    }
    return null;
  }, [messages]);
  const lastUserGerman = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.sender === 'USER') return message.germanText;
    }
    return null;
  }, [messages]);
  const visibleHints = useMemo(() => {
    const seen = new Set<string>();
    const merged: ContextualHint[] = [];
    for (const hint of currentHints) {
      const german = String(hint?.german || '').trim();
      if (!german) continue;
      const key = german.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ german, arabic: hint.arabic || '' });
      if (merged.length >= 4) break;
    }
    return merged;
  }, [currentHints]);

  const [isRefreshingHints, setIsRefreshingHints] = useState(false);
  /** Today's AI hint budget is spent: the button stops pretending to work. */
  const [hintQuotaSpent, setHintQuotaSpent] = useState(false);
  /**
   * ONE small AI call for a hint. AI only: on failure the learner gets the same
   * clear error a failed turn gets, never a stored phrase dressed as a reply.
   */
  const refreshHints = async () => {
    if (isRefreshingHints || hintQuotaSpent) return;
    setIsRefreshingHints(true);
    setHintFailure(null);
    setHintEmpty(false);
    try {
      const lastKatzu = [...messages].reverse().find((m) => m.sender === 'KATZU');
      if (!lastKatzu) return;
      const { hints: fresh, quotaExceeded } = await workerClient.fetchHintsWithStatus({
        scenarioTitle: scenario?.title_de || '',
        cefrLevel: effectiveLevel,
        lastAiReply: lastKatzu.germanText,
        history: messages.map((m) => ({
          sender: m.sender === 'USER' ? 'user' : 'model',
          text: m.germanText,
        })),
      });
      if (quotaExceeded) {
        setHintQuotaSpent(true);
        setHintFailure(messageForCause('busy', uiLanguage));
        logEvent('hints', 'daily hint budget spent');
        return;
      }
      const cleaned = sanitizeHints(fresh, effectiveLevel);
      if (cleaned.length > 0) {
        setCurrentHints(cleaned);
        logEvent('hints', `Hints refreshed manually (${cleaned.length})`);
      } else {
        // A 200 with nothing usable is the documented answer when the scene has
        // no sentence to offer (and the shape the daily scope returns). It is not
        // a failure, so it must not read like one.
        setHintEmpty(true);
        logEvent('hints', 'hint request returned no usable sentence');
      }
    } catch (error) {
      setHintFailure(messageForCause(failureCauseOf(error), uiLanguage));
      logError('hints', 'AI hint request failed');
    } finally {
      setIsRefreshingHints(false);
    }
  };

  const finishSession = async (finalMessages: ChatMessage[], completedNaturally = false) => {
    // Counts only — how many AI calls this session actually made, so the claim
    // "the opener and the word card cost zero" stays measurable after shipping.
    logAiCallTotals(completedNaturally ? 'session_completed' : 'session_ended_early');
    // A failed send is not a spoken sentence: the debrief counts only turns the
    // server accepted (the retry path re-sends them anyway).
    const userMsgs = finalMessages.filter((m) => m.sender === 'USER' && !m.sendFailed);
    const independentMsgs = userMsgs.filter((m) => !m.wasHintUsed);
    const assistedMsgs = userMsgs.filter((m) => m.wasHintUsed);

    // Rule 6: Session accuracy is computed strictly on independent user sentences.
    // The error signal is the DETERMINISTIC corrector's count (or a shown chip),
    // never the model's opinion: the same sentence must score the same every time.
    const userMsgTurns = userMsgs.map((uMsg) => {
      // Find the immediately following Katzu message
      const uIndex = finalMessages.findIndex((m) => m.id === uMsg.id);
      const nextKatzuMsg = finalMessages.slice(uIndex + 1).find((m) => m.sender === 'KATZU');
      const hasError = !!nextKatzuMsg?.hasCorrection || (nextKatzuMsg?.localErrorCount || 0) > 0;
      return {
        wasHintUsed: !!uMsg.wasHintUsed,
        hasError,
      };
    });

    const independentTurns = userMsgTurns.filter((t) => !t.wasHintUsed);
    const accuracy = calculateIndependentAccuracy(
      independentTurns.map((turn) => ({ hasError: turn.hasError })),
    );

    // What the report lists is what the deterministic corrector proved — the same
    // source as the review queue and the mistake bank, so the three never disagree.
    const mistakesList = finalMessages
      .filter((m) => (m.localErrorCount || 0) > 0 && m.localOriginal && m.localCorrected)
      .map((m) => ({
        original: m.localOriginal!,
        corrected: m.localCorrected!,
        grammarRule: m.localRule || t('conv.grammarRuleFallback'),
      }));

    const duration = Math.round((Date.now() - startTime) / 1000);

    // V28 Stage 1D: the learner's last attempt at THIS scenario, for the report's
    // "versus your previous attempt" line. Read from the session table the app
    // already owns; a prior row that recorded no count yields no comparison, so
    // the report never invents a baseline.
    const priorSessions = await db.sessions.toArray();
    const previousAttempt = priorSessions
      .filter(
        (s) =>
          s.scenarioId === scenarioId &&
          typeof s.mistakesCount === 'number' &&
          s.timestamp < startTime,
      )
      .sort((a, b) => b.timestamp - a.timestamp)[0];
    const previousMistakeCount = previousAttempt?.mistakesCount ?? null;

    // Save session record in Dexie
    const sessionRecord: SessionEntity = {
      id: sessionId,
      scenarioId,
      scenarioTitle: scenario ? scenarioTitle(scenario, uiLanguage) : '',
      cefrLevel: effectiveLevel,
      sentencesSpoken: userMsgs.length,
      wordsLearned: userMsgs.length * 4,
      accuracyPercent: accuracy,
      durationSeconds: duration,
      timestamp: Date.now(),
      wasIndependentOnly: assistedMsgs.length === 0,
      independentSentences: independentMsgs.length,
      hintAssistedSentences: assistedMsgs.length,
      mode: sessionMode || 'practice',
      mistakesCount: mistakesList.length,
    };
    // Await the write before handing off to the report: the report decides
    // "first conversation" from this table, and an unawaited put lets it render
    // the returning-learner screen (and delay the Pro offer it earns) for a
    // frame before this row lands. This is the one deliberate exception to
    // flag-off identity: a successful write is visible on the first render.
    //
    // A failed write must never cost the learner the finish. XP, the streak, the
    // user row and the summary are independent of this row and keep running
    // exactly as they did before the await existed; the failure is logged like
    // the background sync failure below, and never rethrown.
    try {
      await db.sessions.put(sessionRecord);
    } catch (error) {
      console.warn('Session record save failed:', error);
    }
    track('conversation_completed', {
      scenarioId,
      count: independentMsgs.length,
      state: accuracy === null ? 'unmeasured' : String(accuracy),
    });
    // V24 Phase 7: the funnel's scenario-level completion — the session record
    // was just persisted, so this only fires for sessions that really finished.
    track('scenario_completed', { scenarioId, count: independentMsgs.length });

    // Update local learning stats; trial entitlement is enforced by the Worker.
    // XP rule is pure + tested (sessionXp): REAL mode carries a higher weight
    // because an unaided conversation is the performance the product builds.
    const earnedXp = sessionXp({
      accuracyPercent: accuracy,
      assistedSentences: assistedMsgs.length,
      mode: sessionMode || 'practice',
    });

    // V28 Stage 3: XP is credited only through the anti-farming daily cap, so a
    // day of grinding pays the same as a few good conversations. `priorSessions`
    // (read above for the report comparison) is exactly today's already-credited
    // evidence — this session is not saved until below.
    const xpCredit = creditXp({
      totalXp: user?.totalXp || 0,
      earnedToday: xpEarnedToday(priorSessions, Date.now()),
      amount: earnedXp,
    });

    // A rank-up is a celebration, not a second progression bar on the path:
    // detect the crossing here, after the one writer of totalXp, and hand it to
    // the report so it can be celebrated once, where the win happened.
    const rankBefore = rankFor(user?.totalXp || 0);
    const rankAfter = rankFor(xpCredit.totalXp);
    const rankUp =
      rankAfter.rankNumber > rankBefore.rankNumber
        ? {
            rankNameAr: rankAfter.rank.nameAr,
            rankNumber: rankAfter.rankNumber,
            totalRanks: rankAfter.totalRanks,
          }
        : undefined;

    // Daily habit loop: consecutive day extends the streak, a missed day resets
    // it honestly, same-day repeats never inflate it (all logic unit-tested).
    const streakResult = recalculateStreak({
      lastActiveDate: user?.lastActiveDate,
      streakDays: user?.streakDays || 0,
    });

    db.users.update('current_user', {
      totalXp: xpCredit.totalXp,
      streakDays: streakResult.streakDays,
      lastActiveDate: localDateKey(),
      updatedAt: Date.now(),
    });

    // V28 Stage 3: today's scenario task is done the moment a conversation ends.
    await markScenarioTaskDone();

    // V29: report what this session measured to the server, which owns the day —
    // so the daily XP cap and the streak are enforced against the SERVER's clock,
    // not this device's. Queued durably; sent by the sync below (or next online).
    enqueueDailyEvent({
      id: sessionEventId(Date.now()),
      type: 'session',
      accuracyPercent: accuracy,
      assistedSentences: assistedMsgs.length,
      mode: sessionMode || 'practice',
    });

    // Auto sync progress to cloud if authenticated (session token only)
    if (user?.sessionToken) {
      workerClient.syncProgress(user.sessionToken).catch((err) => {
        console.warn('Background progress sync failed:', err);
      });
    }

    onCompleteSession({
      scenarioId,
      scenarioTitle: scenario ? scenarioTitle(scenario, uiLanguage) : '',
      cefrLevel: effectiveLevel,
      sentencesSpoken: userMsgs.length,
      accuracyPercent: accuracy,
      durationSeconds: duration,
      independentSentences: independentMsgs.length,
      assistedSentences: assistedMsgs.length,
      mistakes: mistakesList,
      completedNaturally,
      rankUp,
      // Deterministic Phase-2 debrief, built from the same numbers this
      // function just computed — no extra AI call anywhere.
      debrief: buildSessionDebrief({
        scenarioTitle: scenario ? scenarioTitle(scenario, uiLanguage) : '',
        language: uiLanguage,
        level: effectiveLevel,
        mode: sessionMode || 'practice',
        sentencesSpoken: userMsgs.length,
        independentSentences: independentMsgs.length,
        assistedSentences: assistedMsgs.length,
        accuracyPercent: accuracy,
        mistakes: mistakesList,
        previousMistakeCount,
      }),
    });
  };

  const handleToggleAllTranslations = () => {
    setShowAllTranslations((v) => !v);
    setShowArabicTranslation({}); // clear per-message overrides
    triggerHaptic('light');
  };

  // Explicit "end and see summary": the learner can stop before the round target.
  // It runs the same finish path as the last turn, so the report and XP stay honest.
  // Refused while a turn is in flight, after the session already finished, or with
  // no spoken sentence yet (there is nothing to debrief).
  const canEndSession = !isSessionCompleted && !isGenerating && userTurnsCount > 0;
  const endSessionNow = () => {
    if (!canEndSession) return;
    dispatch({ type: 'complete' });
    void finishSession(messages, false);
  };

  /**
   * The learner's «إنهاء» after the persona's goodbye. The session counts as
   * naturally completed: every objective was done, so the report is entitled to
   * say the scene closed — the button only saves them typing a farewell.
   */
  const canFinishAfterClose = isClosed && !isSessionCompleted && !isGenerating;
  const finishAfterClose = () => {
    if (!canFinishAfterClose) return;
    dispatch({ type: 'complete' });
    triggerHaptic('success');
    void finishSession(messages, true);
  };

  return {
    // data
    scenario,
    user,
    isProUser,
    savedWords,
    messages,
    conversation,
    dispatch,
    // state
    inputText,
    setInputText,
    showArabicTranslation,
    showAllTranslations,
    visibleHints,
    isHintRevealed,
    setIsHintRevealed,
    isHintExpanded,
    setIsHintExpanded,
    isRefreshingHints,
    hintQuotaSpent,
    hintFailure,
    hintEmpty,
    showAiDebug,
    turnFailure,
    busySecondsLeft,
    isOffline,
    recheckConnection,
    reportProblem,
    micError,
    isSessionCompleted,
    isGenerating,
    sessionMode,
    realMode,
    setSessionMode,
    effectiveLevel,
    targetTurns,
    userTurnsCount,
    characterNameAr,
    orbState,
    orbTone,
    orbLabelAr,
    orbSize,
    speakingId,
    activeCharIndex,
    /** A4: `false` when the device has no German voice — the screen says so. */
    hasGermanVoice,
    voice,
    paywall,
    setPaywall,
    selectedWordForInsight,
    setSelectedWordForInsight,
    insightUnresolved,
    retryWordLookup,
    knownWords,
    // refs
    scrollRef,
    inputRef,
    // handlers
    handleOrbPress,
    handleTypeInstead,
    handleToggleTranslation,
    handleToggleAllTranslations,
    handleTranscriptScroll,
    handleWordClick,
    handleToggleSaveWord,
    handleSpeak,
    handleSlowSpeak,
    speakText,
    handleSendMessage,
    retryFailedTurn,
    requestOpenerTranslation,
    handleUseHint,
    refreshHints,
    canEndSession,
    endSessionNow,
    // Roleplay progress: the header's done/total, and the server's close flag.
    objectivesDone: objectiveState.done,
    objectivesTotal: objectiveState.total,
    isClosed,
    canFinishAfterClose,
    finishAfterClose,
  };
}
