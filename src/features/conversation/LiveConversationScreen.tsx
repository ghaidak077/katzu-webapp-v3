import React, { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Languages, MoreHorizontal, RefreshCw, Shuffle } from 'lucide-react';
import { useLiveQuery } from 'dexie-react-hooks';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { db } from '@/lib/db/katzuDb';
import { isCheckpointScenario, unitForScenario } from '@/lib/units/units';
import { Modal } from '@/components/ui/Modal';
import { GlassButton } from '@/components/glass/GlassButton';
import { WordInsightBottomSheet } from '@/components/sheets/WordInsightBottomSheet';
import { PaywallModal } from '@/components/sheets/PaywallModal';
import { reportConversationExchange } from '@/lib/api/conversationConsent';
import { workerClient } from '@/lib/api/workerClient';
import { buildReportExchange, type ConversationReportExchange } from '@/lib/conversation/reportExchange';
import { triggerHaptic } from '@/lib/utils/haptics';
import { noGermanVoiceMessage } from '@/lib/speech/useSpeechOutput';
import { sessionModeCopy } from '@/lib/conversation/turnPlan';
import { freeSessionsCopy } from '@/lib/entitlement/trialCopy';
import { noHintMessage } from '@/lib/conversation/failureCopy';
import { scenarioGoal } from '@/lib/conversation/scenarioGoals.generated';
import { track } from '@/lib/analytics/client';
import { acquireUpdateHold } from '@/lib/pwa/updatePrompt';
import type { SessionDebrief } from '@/lib/debrief/debrief';
import type { CEFRLevel, ChatMessage, ScenarioEntity } from '@/types/models';
import { ConversationDock } from './ConversationDock';
import { ConversationTranscript } from './ConversationTranscript';
import { useLiveConversation } from './useLiveConversation';
import { HintDock } from './HintDock';
import { useLanguage } from '@/lib/i18n/LanguageProvider';
import { scenarioTitle } from '@/lib/content/titles';

export interface LiveConversationScreenProps {
  scenarioId: string;
  vocabularyContext?: string[];
  grammarId?: string;
  /** The B1 mock part this screen is running, when it is running one. */
  mockPart?: { grant: string; partIndex: number; openerDe: string; topicId: string };
  /**
   * Chrome rendered between the header and the chat — the mock's part banner and
   * timer. Passed in (not built here) so the exam owns its own clock and this
   * screen stays a layout.
   */
  examChrome?: React.ReactNode;
  /** Skip the help/no-help chooser: an exam has one way to run it. */
  autoStartMode?: 'practice' | 'real';
  /**
   * Phase 3: the learner chooses what to talk about, never the level. Tapping a
   * topic moves to that scenario's page in the same unit; the level stays the
   * one on the profile. Omitted in designs/tests where there is nowhere to go.
   */
  onChooseTopic?: (scenarioId: string) => void;
  onBack: () => void;
  onOpenSubscription?: () => void;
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
    debrief: SessionDebrief;
    completedNaturally?: boolean;
    /** Present only when this session crossed a rank threshold. */
    rankUp?: { rankNameAr: string; rankNumber: number; totalRanks: number };
  }) => void;
}

/**
 * The live conversation screen (V40 layout).
 *
 * All conversation logic — state machine, voice, turn sending, session finishing —
 * lives in `useLiveConversation`. This file is the layout:
 *
 *   header (back · title + round segments + level · ⋯)
 *   → chat (the flexible hero, nothing floating over it)
 *   → bottom input bar (hint · field · orb/send)
 *
 * The difficulty and translate controls moved into the ⋯ sheet, so the header is
 * three controls at most, and the orb is now the input bar's action button rather
 * than a card above the chat.
 */
export const LiveConversationScreen: React.FC<LiveConversationScreenProps> = ({
  scenarioId,
  vocabularyContext,
  grammarId,
  mockPart,
  examChrome,
  autoStartMode,
  onChooseTopic,
  onBack,
  onOpenSubscription,
  onCompleteSession,
}) => {
  const { t, uiLanguage } = useLanguage();
  const [optionsOpen, setOptionsOpen] = useState(false);
  /**
   * A bad-reply report: the exchange waiting for confirmation, and its send
   * state. The target is built only when the learner taps the flag, so nothing
   * can be sent without that tap; `sent` is terminal for this exchange.
   */
  const [reportTarget, setReportTarget] = useState<ConversationReportExchange | null>(null);
  const [reportState, setReportState] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle');
  const [reportError, setReportError] = useState('');
  /**
   * The visual viewport, when the engine has one.
   *
   * `100dvh` tracks the browser chrome, but on iOS Safari the soft keyboard shrinks
   * only the *visual* viewport, not the layout one — so the input bar would sit
   * underneath the keys. Sizing the screen to `visualViewport.height` keeps the
   * field just above the keyboard on every engine that reports it; the `dvh` class
   * below is the fallback where it does not.
   */
  const [viewportHeight, setViewportHeight] = useState<number | null>(null);
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!vv) return;
    const update = () => setViewportHeight(vv.height);
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, []);

  const live = useLiveConversation({
    scenarioId,
    vocabularyContext,
    grammarId,
    mockPart,
    onBack,
    onCompleteSession,
  });

  const {
    // data
    user,
    isProUser,
    messages,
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
    objectivesDone,
    objectivesTotal,
    isClosed,
    canFinishAfterClose,
    finishAfterClose,
    characterNameAr,
    orbState,
    orbTone,
    orbLabelAr,
    speakingId,
    activeCharIndex,
    // A4: `false` when the device has no German voice, `null` until it knows.
    hasGermanVoice,
    voice,
    paywall,
    setPaywall,
    selectedWordForInsight,
    setSelectedWordForInsight,
    knownWords,
    // refs
    scrollRef,
    inputRef,
    // handlers
    handleOrbPress,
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
  } = live;

  /**
   * Phase 3: topic, not level.
   *
   * The learner already has a level on the profile; asking them to move it
   * mid-conversation made a learning decision into a settings chore, and on the
   * free tier it opened a paywall in the middle of a unit. So the sheet offers
   * what the conversation is *about* — three scenarios from the current unit
   * plus a surprise — and never moves the level. Offered only before the first
   * learner turn, because switching topic discards nothing at that point.
   */
  const unit = useMemo(() => unitForScenario(scenarioId), [scenarioId]);
  const unitScenarioRows =
    useLiveQuery(
      async (): Promise<ScenarioEntity[]> =>
        unit ? db.scenarios.where('id').anyOf(unit.scenarioIds).toArray() : [],
      [unit?.id],
    ) || [];
  const topicChoices = useMemo(() => {
    if (!unit || userTurnsCount > 0) return [];
    const titles = new Map(unitScenarioRows.map((row) => [row.id, scenarioTitle(row, uiLanguage)]));
    return unit.scenarioIds
      .filter((id) => id !== scenarioId && !isCheckpointScenario(id))
      .slice(0, 3)
      .map((id) => ({ id, titleAr: titles.get(id) || id }));
  }, [unit, unitScenarioRows, scenarioId, userTurnsCount]);
  const surpriseTopics = useMemo(
    () =>
      unit
        ? unit.scenarioIds.filter((id) => id !== scenarioId && !isCheckpointScenario(id))
        : [],
    [unit, scenarioId],
  );
  const chooseTopic = (id: string) => {
    setOptionsOpen(false);
    onChooseTopic?.(id);
  };
  const chooseSurpriseTopic = () => {
    if (surpriseTopics.length === 0) return;
    chooseTopic(surpriseTopics[Math.floor(Math.random() * surpriseTopics.length)]);
  };

  const handleReportReply = (message: ChatMessage) => {
    const exchange = buildReportExchange(messages, message.id);
    if (!exchange) return;
    setReportError('');
    setReportState('idle');
    setReportTarget(exchange);
  };

  const closeReport = () => {
    if (reportState === 'sending') return;
    setReportTarget(null);
    setReportState('idle');
    setReportError('');
  };

  /**
   * Exactly one request per confirmed tap: the button is disabled while
   * `sending`, and `sent` cannot be sent again. The exchange itself was frozen
   * when the flag was tapped, so later transcript changes cannot widen it.
   */
  const sendReport = async () => {
    if (!reportTarget || reportState === 'sending' || reportState === 'sent') return;
    setReportState('sending');
    setReportError('');
    const result = await reportConversationExchange(workerClient, {
      learnerText: reportTarget.learnerText,
      replyText: reportTarget.replyText,
      scenarioId,
      cefrLevel: effectiveLevel,
      turnIndex: reportTarget.turnIndex,
    });
    if (result.ok) {
      setReportState('sent');
      return;
    }
    setReportState('error');
    setReportError(
      result.error === 'unauthenticated'
        ? t('conv.report.errLogin')
        : result.error === 'logging_unavailable'
          ? t('conv.report.errServer')
          : t('conv.report.errNetwork'),
    );
  };

  // A deploy installs a new bundle but must not reload over a live conversation:
  // the messages exist only in this component until the session ends and is
  // written to Dexie. The prompt stays visible; its button waits for this hold.
  const conversationInProgress = messages.length > 0 && !isSessionCompleted;
  useEffect(() => {
    if (!conversationInProgress) return;
    return acquireUpdateHold();
  }, [conversationInProgress]);

  // An exam has no "with help / without help" question: the mock starts as it is.
  // The setter is stable, so this runs once per mount and never re-fires.
  useEffect(() => {
    if (autoStartMode) setSessionMode(autoStartMode);
  }, [autoStartMode, setSessionMode]);

  if (!sessionMode) {
    return (
      <div className="flex min-h-screen max-w-md mx-auto flex-col justify-center bg-black p-6 text-kz-ink">
        <button
          type="button"
          onClick={onBack}
          // 38px measured: a 20px icon in 8px padding, under the 44px floor.
          className="mb-8 flex min-h-touch min-w-touch items-center justify-center self-start rounded-2xl kz-chip border border-white/10 bg-white/5 p-2"
          aria-label={t('conv.backAria')}
        >
          <ArrowRight className="h-5 w-5 text-kz-inkDim" />
        </button>
        <div className="mb-6 text-center">
          <h1 className="kz-ar-title mb-2 font-bold">{t('conv.modeTitle')}</h1>
          <p className="kz-ar-caption text-kz-inkDim">{t('conv.modeBody')}</p>
        </div>
        <div className="space-y-3">
          {/* V32: two equal cards asked a learner who has never spoken German to
              choose between "with help" and "without help" — a judgement they
              cannot make yet. PRACTICE is now marked recommended and the whole
              card is one tap to START; REAL mode stays exactly one tap below, so
              recommending a default never takes the choice away. */}
          <button
            type="button"
            onClick={() => setSessionMode('practice')}
            className="w-full rounded-3xl border border-primary/50 bg-primary/10 p-5 text-start transition-colors pointer-hover:bg-primary/15"
          >
            <span className="mb-1 flex items-center justify-between gap-2">
              <strong className="kz-ar-caption block text-primary">
                {sessionModeCopy('practice', uiLanguage).labelAr}
              </strong>
              <span className="kz-ar-micro shrink-0 rounded-full border border-primary/40 px-2 py-0.5 font-bold text-primary">
                {t('conv.modeRecommended')}
              </span>
            </span>
            <span className="kz-ar-micro block text-kz-inkDim">
              {sessionModeCopy('practice', uiLanguage).descriptionAr}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setSessionMode('real')}
            className="w-full rounded-3xl kz-chip border border-white/10 bg-white/5 p-5 text-start transition-colors pointer-hover:bg-white/10"
          >
            <strong className="kz-ar-caption mb-1 block text-kz-inkDim">
              {sessionModeCopy('real', uiLanguage).labelAr}
            </strong>
            <span className="kz-ar-micro text-kz-inkFaint">
              {sessionModeCopy('real', uiLanguage).descriptionAr}
            </span>
          </button>
          {/* B5: the allowance, said HERE — where it is about to be spent — and
              not only at the wall. The learner used to learn how many free
              conversations they had at the moment the last one ran out; the count
              comes from the server's ledger (B2 stores it on every open), and
              when the ledger could not be read nothing is claimed at all, because
              `freeSessionsCopy` says so rather than printing a stale local 3. */}
          {!isProUser && typeof user?.freeSessionsRemaining === 'number' && (
            <p data-testid="free-allowance" className="kz-ar-micro text-kz-inkDim">
              {freeSessionsCopy(user.freeSessionsRemaining)}
            </p>
          )}
          <button
            type="button"
            onClick={() => setSessionMode('practice')}
            className="w-full rounded-2xl px-4 py-3 text-center font-arabic text-xs font-bold text-kz-lavender transition-colors pointer-hover:text-kz-ink min-h-touch"
          >
            {t('conv.startPracticeNow')}
          </button>
        </div>
      </div>
    );
  }

  // A short, honest status line under the chat only while it has something to say.
  const statusLabelAr = voice.isRecording
    ? t('conv.status.listening')
    : voice.mode === 'recorder'
      ? t('conv.status.openingMic')
      : live.conversation.status === 'transcribing'
        ? t('conv.status.transcribing')
        : !voice.isSupported
          ? t('conv.voiceUnavailable')
          : null;

  const showEmptyHint = messages.length <= 1 && !isGenerating && !isSessionCompleted;

  return (
    // The whole screen is one column that fits the visible viewport. The transcript
    // is the only flexible row, so it takes every pixel the chrome does not.
    //
    // `kz-viewport-pin` rather than a bare `h-[100dvh]`: it carries a `100vh`
    // fallback first, so an engine without `dvh` (Safari < 15.4) gets a full-height
    // column instead of a collapsed one.
    <div
      className="kz-viewport-pin relative mx-auto flex max-w-md flex-col overflow-hidden bg-kz-soft-black text-kz-ink"
      style={viewportHeight ? { height: viewportHeight } : undefined}
    >
      {/* A single low radial light behind the chat, so the screen reads as one
          surface instead of a black rectangle with a header glued on. */}
      <div aria-hidden className="kz-conversation-bg pointer-events-none absolute inset-0" />

      {/* Header: back · title with the round segments · ⋯. Three controls at most;
          difficulty and translate live behind the ⋯. */}
      <header className="relative z-20 shrink-0 border-b border-white/[0.06] bg-kz-soft-black/50 px-2 py-1 backdrop-blur-sm">
        <div className="flex items-center gap-1">
          <button
            onClick={onBack}
            aria-label={t('conv.backAria')}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl text-kz-inkDim transition-colors pointer-hover:bg-white/10"
          >
            <ArrowRight className="h-5 w-5" />
          </button>

          <div className="min-w-0 flex-1 px-1">
            <p className="kz-ar-caption truncate text-center text-kz-ink">{characterNameAr}</p>
            {/* The scene's goal in the learner's language — Arabic, English or
                Indonesian — so every learner gets the same briefing under the title. */}
            {scenarioGoal(scenarioId, uiLanguage) && (
              <p
                data-testid="scenario-goal"
                className="kz-ar-micro mt-0.5 truncate text-center text-kz-inkDim"
              >
                {t('conv.mission', { goal: scenarioGoal(scenarioId, uiLanguage) })}
              </p>
            )}
            <div className="mt-1 flex items-center justify-center gap-2">
              {/* Progress is the SCENE's objectives, not turns taken: a turn is
                  effort, an objective is something the learner actually did.
                  Why it is empty before the first reply: the total comes from
                  the server's plan, which the opener does not need. */}
              {objectivesTotal > 0 && (
                <>
                  <div
                    data-testid="objective-progress"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={objectivesTotal}
                    aria-valuenow={objectivesDone.length}
                    aria-label={t('conv.objectivesAria', {
                      done: objectivesDone.length,
                      total: objectivesTotal,
                    })}
                    className="flex items-center gap-1"
                  >
                    {Array.from({ length: objectivesTotal }).map((_, index) => (
                      <span
                        key={index}
                        className={`h-1 w-4 rounded-full transition-colors duration-fast ${
                          index < objectivesDone.length ? 'bg-primary' : 'bg-white/15'
                        }`}
                      />
                    ))}
                  </div>
                  <span data-testid="objective-progress-label" className="kz-ar-micro shrink-0 text-kz-inkFaint">
                    {t('conv.objectiveCount', {
                      done: objectivesDone.length,
                      total: objectivesTotal,
                    })}
                  </span>
                </>
              )}
              <span
                data-testid="level-chip"
                className="kz-de-caption shrink-0 rounded-full border border-white/10 px-1.5 font-german font-bold text-kz-lavender"
              >
                {effectiveLevel}
              </span>
            </div>
          </div>

          <button
            onClick={() => setOptionsOpen(true)}
            aria-label={t('conv.optionsTitle')}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl text-kz-inkDim transition-colors pointer-hover:bg-white/10"
          >
            <MoreHorizontal className="h-5 w-5" />
          </button>
        </div>
      </header>

      {/* The mock's own banner and clock, when this conversation is a mock part. */}
      {examChrome}

      <ConversationTranscript
        scrollRef={scrollRef}
        onScroll={handleTranscriptScroll}
        messages={messages}
        showArabicTranslation={showArabicTranslation}
        showAllTranslations={showAllTranslations}
        knownWords={knownWords}
        showHelp={!realMode}
        isGenerating={isGenerating}
        isSessionCompleted={isSessionCompleted}
        speakingId={speakingId}
        activeCharIndex={activeCharIndex}
        onToggleTranslation={handleToggleTranslation}
        onRetryTranslation={requestOpenerTranslation}
        onSpeak={handleSpeak}
        onSlowSpeak={handleSlowSpeak}
        onReportReply={handleReportReply}
        onWordClick={handleWordClick}
        showAiDebug={showAiDebug}
      />

      {/* Empty / first state: one line telling the learner what the microphone is
          for. It disappears the moment the conversation has something in it. */}
      {showEmptyHint && (
        <p className="pointer-events-none px-4 pb-1 text-center kz-ar-caption text-kz-inkDim">
          {t('conv.emptyHint')}
        </p>
      )}

      {statusLabelAr && (
        <p
          className="pointer-events-none px-4 pb-1 text-center kz-ar-micro font-semibold text-kz-lavender"
          role="status"
        >
          {statusLabelAr}
        </p>
      )}

      {/* A4: no German voice on this device. Silence reads as a broken app, and
          the learner would keep tapping the speaker; one line stops that. */}
      {hasGermanVoice === false && (
        <p
          data-testid="no-german-voice"
          className="shrink-0 px-4 pb-1 text-center kz-ar-micro leading-relaxed text-kz-warm"
        >
          {noGermanVoiceMessage(uiLanguage)}
        </p>
      )}

      {/* Whose turn it is, said once and quietly. The learner should never have
          to infer it from a typing dot. */}
      {!realMode && !isSessionCompleted && !isGenerating && messages.length > 1 && (
        <p data-testid="your-turn-cue" className="shrink-0 px-4 pb-0.5 text-center kz-ar-micro font-semibold text-kz-lavender">
          {t('conv.yourTurn')}
        </p>
      )}

      {/* The persona has said goodbye: the learner can answer with their own
          farewell (the next send closes the session) or finish right here. */}
      {isClosed && !isSessionCompleted && (
        <div data-testid="closed-scene" className="mx-3 mb-1 shrink-0 rounded-2xl border border-primary/30 bg-primary/10 px-3 py-2">
          <p className="kz-ar-micro leading-relaxed text-kz-ink">
            {t('conv.closedBody')}
          </p>
          <button
            type="button"
            onClick={finishAfterClose}
            disabled={!canFinishAfterClose}
            className="mt-1.5 flex min-h-touch items-center rounded-full bg-primary px-3 kz-ar-micro font-bold text-on-lavender transition-colors pointer-hover:brightness-110 disabled:opacity-40"
          >
            {t('conv.finishAndSummary')}
          </button>
        </div>
      )}

      {/* The hint dock: the sentence for THIS question, its Arabic, and the
          three ways to use it. It never inserts text and never sends. Hints are
          AI only, so when a reply carries none the dock asks for one instead of
          showing a stored line. */}
      {!realMode && !isSessionCompleted && !isClosed && visibleHints[0] && (
        <HintDock
          hint={visibleHints[0]}
          typed={inputText}
          disabled={isGenerating}
          onSpeak={(text) => speakText(text)}
          onSlowSpeak={(text) => speakText(text, 0.6)}
          onTypeMyself={() => {
            triggerHaptic('light');
            inputRef.current?.focus();
          }}
        />
      )}
      {!realMode && !isSessionCompleted && !isClosed && !visibleHints[0] && userTurnsCount > 0 && (
        <div dir="rtl" data-testid="hint-request" className="mx-3 mb-0.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              triggerHaptic('light');
              void refreshHints();
            }}
            disabled={isRefreshingHints || hintQuotaSpent || isOffline}
            className="kz-ar-micro flex min-h-touch items-center gap-1.5 rounded-full border border-kz-lavender/30 bg-white/[0.04] px-3 font-semibold text-kz-lavender transition-colors pointer-hover:bg-white/10 disabled:opacity-40"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isRefreshingHints ? 'kz-animated animate-spin' : ''}`} />
            {t('conv.requestHint')}
          </button>
          {hintFailure && (
            <p role="alert" className="mt-1 kz-ar-micro text-status-error">
              {hintFailure}
            </p>
          )}
          {hintEmpty && !hintFailure && (
            <p data-testid="hint-empty" className="mt-1 kz-ar-micro leading-relaxed text-kz-inkDim">
              {noHintMessage(uiLanguage)}
            </p>
          )}
        </div>
      )}

      {/* The bottom input bar: hint · field · orb/send. */}
      <ConversationDock
        showHelp={!realMode}
        micError={micError}
        turnFailure={turnFailure}
        busySecondsLeft={busySecondsLeft}
        isOffline={isOffline}
        onRecheckConnection={recheckConnection}
        onRetryTurn={retryFailedTurn}
        onReportProblem={reportProblem}
        showAiDebug={showAiDebug}
        orbState={orbState}
        orbTone={orbTone}
        orbLabelAr={orbLabelAr}
        orbReadLevel={voice.read}
        orbDisabled={!voice.isSupported || isOffline || live.conversation.status === 'quota_exhausted'}
        isRecording={voice.isRecording}
        isCoachSpeaking={speakingId !== null}
        interimText={voice.interimText}
        onOrbPress={() => {
          // A tap on the microphone is a physical event; say so on the hand as well
          // as on the screen, where the platform can.
          triggerHaptic('light');
          void handleOrbPress();
        }}
        onDismissError={() => dispatch({ type: 'dismiss_error' })}
        inputRef={inputRef}
        inputText={inputText}
        isGenerating={isGenerating}
        onInputTextChange={setInputText}
        onInputKeyDown={(key) => key === 'Enter' && handleSendMessage()}
        onSend={() => handleSendMessage()}
      />

      {/* ⋯: the conversation-level controls, out of the header and into a sheet. */}
      <BottomSheet isOpen={optionsOpen} onClose={() => setOptionsOpen(false)} title={t('conv.optionsTitle')}>
        <div className="space-y-1">
          {topicChoices.length > 0 && (
            <div data-testid="topic-choices" className="pb-2">
              <p className="px-3 pb-2 kz-ar-micro font-semibold text-kz-inkDim">{t('conv.topicLabel')}</p>
              <div className="flex flex-wrap gap-2 px-3">
                {topicChoices.map((topic) => (
                  <button
                    key={topic.id}
                    onClick={() => chooseTopic(topic.id)}
                    className="flex min-h-touch items-center rounded-full border border-white/10 bg-white/5 px-3 kz-ar-caption text-kz-ink transition-colors pointer-hover:bg-white/10"
                  >
                    {topic.titleAr}
                  </button>
                ))}
                {surpriseTopics.length > 0 && (
                  <button
                    onClick={chooseSurpriseTopic}
                    className="flex min-h-touch items-center gap-1.5 rounded-full border border-primary/40 bg-primary/10 px-3 kz-ar-caption font-semibold text-kz-lavender transition-colors pointer-hover:bg-primary/15"
                  >
                    <Shuffle className="h-3.5 w-3.5" aria-hidden />
                    {t('conv.surpriseMe')}
                  </button>
                )}
              </div>
            </div>
          )}
          {!realMode && (
            <button
              onClick={handleToggleAllTranslations}
              aria-label={showAllTranslations ? t('conv.hideAllAria') : t('conv.showAllAria')}
              className="flex min-h-control w-full items-center justify-between rounded-control px-3 kz-ar-caption text-kz-ink transition-colors pointer-hover:bg-white/5"
            >
              <span className="flex items-center gap-2">
                <Languages className="h-4 w-4 text-kz-inkDim" />
                {t('conv.showAllTranslations')}
              </span>
              <span
                className={`kz-ar-micro rounded-full px-2 py-0.5 font-bold ${
                  showAllTranslations ? 'bg-primary text-on-lavender' : 'bg-white/10 text-kz-inkDim'
                }`}
              >
                {showAllTranslations ? t('conv.on') : t('conv.off')}
              </span>
            </button>
          )}
          <div className="mt-2 border-t border-white/10 pt-2">
            <button
              onClick={() => {
                setOptionsOpen(false);
                live.endSessionNow();
              }}
              disabled={!live.canEndSession}
              className="flex min-h-control w-full items-center justify-center rounded-control px-3 kz-ar-caption font-bold text-primary transition-colors pointer-hover:bg-white/5 disabled:opacity-40"
            >
              {t('conv.finishAndSummary')}
            </button>
            {isClosed && (
              <p className="mt-1 px-3 kz-ar-micro text-kz-inkDim">
                {t('conv.closedNote')}
              </p>
            )}
            {!live.canEndSession && (
              <p className="mt-1 px-3 kz-ar-micro text-kz-inkFaint">
                {t('conv.needOneSentence')}
              </p>
            )}
          </div>
        </div>
      </BottomSheet>

      {/* Reporting one bad reply. The confirmation is the consent: nothing is
          sent until the learner taps «إرسال», and the honest line says this
          works even while conversation review is switched off in Settings. */}
      <Modal
        isOpen={!!reportTarget}
        onClose={closeReport}
        title={t('conv.reportReply')}
      >
        {reportState === 'sent' ? (
          <div className="space-y-4">
            <p className="kz-ar-body leading-relaxed text-kz-ink">
              {t('conv.report.sent')}
            </p>
            <p className="kz-ar-micro leading-relaxed text-kz-inkDim">
              {t('conv.report.sentBody')}
            </p>
            <GlassButton variant="secondary" fullWidth onClick={closeReport}>
              {t('common.close')}
            </GlassButton>
          </div>
        ) : (
          <div className="space-y-4">
            <p className="kz-ar-body font-bold leading-relaxed text-kz-ink">
              {t('conv.report.confirm')}
            </p>
            <p className="kz-ar-micro leading-relaxed text-kz-inkDim">
              {t('conv.report.body')}
            </p>
            <p className="kz-ar-micro leading-relaxed text-kz-inkDim">
              {t('conv.report.consentNote')}
            </p>
            {reportError && (
              <p role="alert" className="kz-ar-micro leading-relaxed text-kz-warm">
                {reportError}
              </p>
            )}
            <div className="flex gap-2">
              <GlassButton
                variant="secondary"
                className="flex-1"
                disabled={reportState === 'sending'}
                onClick={sendReport}
              >
                {reportState === 'sending' ? t('conv.report.sending') : t('conv.report.send')}
              </GlassButton>
              <GlassButton
                variant="quiet"
                className="flex-1"
                disabled={reportState === 'sending'}
                onClick={closeReport}
              >
                {t('common.cancel')}
              </GlassButton>
            </div>
          </div>
        )}
      </Modal>

      {/* Word Insight Bottom Sheet */}
      <WordInsightBottomSheet
        word={selectedWordForInsight}
        isOpen={!!selectedWordForInsight}
        onClose={() => setSelectedWordForInsight(null)}
        isSaved={live.savedWords.some((sw) => sw.wordId === selectedWordForInsight?.id)}
        onToggleSave={handleToggleSaveWord}
        unresolved={live.insightUnresolved}
        onRetry={live.retryWordLookup}
      />

      {/* Pro Paywall (level lock, quota exhaustion) */}
      <PaywallModal
        isOpen={paywall.isOpen}
        onClose={() => setPaywall((p) => ({ ...p, isOpen: false }))}
        onUpgrade={() => {
          setPaywall((p) => ({ ...p, isOpen: false }));
          if (onOpenSubscription) onOpenSubscription();
        }}
        title={paywall.title || undefined}
        description={paywall.description || undefined}
      />
    </div>
  );
};
