import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/lib/db/katzuDb';
import { useSpeechOutput } from '@/lib/speech/useSpeechOutput';
import { enrolStudiedPhrases, enrolStudiedVocabulary } from '@/lib/srs/store';
import { workerClient } from '@/lib/api/workerClient';
import {
  DRILL_SIZE,
  buildDrillQueue,
  describeDrillResult,
  diffDictation,
  type DictationResult,
  type DrillItem,
} from '@/lib/listening/drill';
import { GermanText } from '@/components/common/GermanText';
import { KatzuMascot } from '@/components/common/KatzuMascot';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { StepTrail } from '@/components/ui/StepTrail';
import { Badge } from '@/components/ui/Badge';
import { LtrCounter } from '@/components/common/LtrCounter';
import { triggerHaptic } from '@/lib/utils/haptics';
import { buildWordBank } from '@/lib/utils/wordBank';
import { track } from '@/lib/analytics/client';
import { ArrowLeft, CheckCircle2, Headphones, RotateCcw, Sparkles, Volume2, XCircle } from 'lucide-react';
import { useLanguage } from '@/lib/i18n/LanguageProvider';

export interface ListeningScreenProps {
  onBack: () => void;
}

/**
 * The three moves of a dictation, in order.
 *
 * The audit found this screen never numbered its steps, so a learner had to infer
 * listen → type → check from the layout. Numbered, the same screen teaches its
 * own procedure and the next one is never a surprise.
 */
const LISTENING_STEPS = ['listening.step.listen', 'listening.step.write', 'listening.step.check'] as const;

function speechIsAvailable(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

/**
 * Dictation: hear German, write German. The German text is never on screen before
 * the learner answers — that is the whole exercise — and on a device with no
 * speech synthesis the sentence is shown briefly and hidden instead, so the drill
 * still works rather than becoming a dead end.
 */
export const ListeningScreen: React.FC<ListeningScreenProps> = ({ onBack }) => {
  const { t, uiLanguage } = useLanguage();
  const user = useLiveQuery(() => db.users.get('current_user'));

  const [queue, setQueue] = useState<DrillItem[] | null>(null);
  const startedRef = useRef(false);
  const completionTrackedRef = useRef(false);
  const [index, setIndex] = useState(0);
  const [typed, setTyped] = useState('');
  const [result, setResult] = useState<DictationResult | null>(null);
  const [tally, setTally] = useState({ correct: 0, close: 0 });
  const [peekVisible, setPeekVisible] = useState(false);

  const audioAvailable = useMemo(() => speechIsAvailable(), []);
  const { speak } = useSpeechOutput({ speed: user?.speechSpeed || 1.0 });
  const { speak: speakSlow } = useSpeechOutput({ speed: 0.8 });

  useEffect(() => {
    // Waits for the stored level: starting before it loads would drill every
    // learner at A1. Every read below resolves even when it fails, so the screen
    // can never be left on a spinner.
    if (startedRef.current || !user) return;
    startedRef.current = true;
    void (async () => {
      // Starter phrases are otherwise fetched one scenario at a time, so a learner
      // who has not opened one yet would only ever hear single words — but
      // understanding a whole sentence is the point. Top the pool up in parallel.
      const scenarios = await db.scenarios.toArray().catch(() => []);
      await Promise.all(
        scenarios.map((scenario) => workerClient.fetchScenarioDetail(scenario.id).catch(() => null)),
      );
      const [vocabulary, phrases] = await Promise.all([
        db.vocabulary.toArray().catch(() => []),
        db.starter_phrases.toArray().catch(() => []),
      ]);
      setQueue(buildDrillQueue({ vocabulary, phrases }, user.cefrLevel || 'A1', DRILL_SIZE, Math.random, new Set(), uiLanguage));
    })();
  }, [user]);

  const current = queue && index < queue.length ? queue[index] : null;
  const finished = queue !== null && index >= queue.length;

  // The words of the sentence the ear is trying to catch. The audio is the prompt
  // and the German is the answer — the same shape as an `ar_to_de` review card —
  // so the same bank applies; a single-word item has no bank (one chip would be
  // the whole answer).
  const wordBank = useMemo(() => buildWordBank(current?.german || ''), [current?.german]);

  // The drill's result used to exist only on this screen, so "how is your
  // listening?" had no honest answer anywhere in the app. One row per finished
  // drill is what the skills card reads.
  const recordedRef = useRef(false);
  useEffect(() => {
    if (!finished || recordedRef.current || index === 0) return;
    recordedRef.current = true;
    void db.skill_practice.add({
      userId: 'current_user',
      skill: 'listening',
      score: Math.round((tally.correct / index) * 100),
      at: Date.now(),
    });
    // Funnel signal: a finished dictation run is the app's listening proof.
    if (!completionTrackedRef.current) {
      completionTrackedRef.current = true;
      track('listening_completed', { skill: 'listening', count: tally.correct });
    }
  }, [finished, index, tally.correct]);

  // Play (or briefly show) the sentence when a new item appears.
  useEffect(() => {
    if (!current) return;
    setTyped('');
    setResult(null);
    if (audioAvailable) {
      speak(current.german);
      return;
    }
    // Without speech the sentence stays on screen until the learner hides it, so
    // the drill can always be finished. Hiding it is an explicit memory challenge.
    setPeekVisible(true);
  }, [current, audioAvailable, speak]);

  const check = (e: React.FormEvent) => {
    e.preventDefault();
    if (!current || !typed.trim()) return;
    const outcome = diffDictation(current.german, typed);
    setResult(outcome);
    if (outcome.verdict === 'correct') setTally((prev) => ({ ...prev, correct: prev.correct + 1 }));
    if (outcome.verdict === 'close') setTally((prev) => ({ ...prev, close: prev.close + 1 }));
    triggerHaptic(outcome.verdict === 'correct' ? 'success' : 'error');
    speak(current.german);
  };

  const next = async () => {
    if (current && result && result.verdict !== 'correct') {
      // What the ear missed comes back: this is the same queue the rest of the app
      // reviews from, so listening gaps are not a separate forgotten list.
      if (current.kind === 'vocab') {
        const word = await db.vocabulary.get(current.sourceId);
        if (word) await enrolStudiedVocabulary([word]);
      } else {
        const phrase = await db.starter_phrases.get(current.sourceId);
        if (phrase) await enrolStudiedPhrases([phrase]);
      }
    }
    setIndex((i) => i + 1);
  };

  if (queue === null) {
    return (
      <div className="min-h-screen bg-black text-text-primary flex items-center justify-center" role="status" aria-live="polite">
        <span className="font-arabic text-text-secondary">{t('listening.preparing')}</span>
      </div>
    );
  }

  if (!queue.length) {
    return (
      <div className="min-h-screen bg-black text-text-primary p-6 max-w-md mx-auto flex flex-col items-center justify-center text-center">
        <KatzuMascot name="peace" className="w-36 h-36 object-contain mb-4" />
        <h2 className="text-xl font-bold font-arabic mb-2">{t('listening.emptyTitle')}</h2>
        <p className="text-sm font-arabic text-text-secondary leading-relaxed max-w-xs">
          {t('listening.emptyBody')}
        </p>
        <Button className="mt-6" onClick={onBack}>
          <ArrowLeft className="w-4 h-4" /> {t('listening.back')}
        </Button>
      </div>
    );
  }

  if (finished) {
    return (
      <div className="min-h-screen bg-black text-text-primary p-6 max-w-md mx-auto flex flex-col justify-center">
        <Card variant="hero" glow className="text-center">
          <KatzuMascot name="celebrating" className="w-28 h-28 object-contain mx-auto mb-3" />
          <h2 className="text-xl font-bold font-arabic mb-1">{t('listening.finishedTitle')}</h2>
          <p className="text-xs text-text-secondary font-arabic mb-4">
            {t('listening.tally', { total: index, correct: tally.correct, close: tally.close })}
          </p>
          <p className="text-micro text-text-muted font-arabic mb-4 leading-relaxed">
            {describeDrillResult(tally.correct, index, uiLanguage)}
          </p>
          <Button className="w-full" onClick={onBack}>
            <ArrowLeft className="w-4 h-4" /> {t('listening.back')}
          </Button>
        </Card>
      </div>
    );
  }

  const progressPercent = Math.round((index / queue.length) * 100);

  // Which move the learner is on: the prompt is showing (1), they are writing (2),
  // or the answer is back and they are reading it (3).
  const step = result !== null ? 2 : typed.trim() ? 1 : 0;

  return (
    <div className="min-h-screen bg-black text-text-primary p-4 max-w-md mx-auto pb-28">
      <div className="flex items-center justify-between mb-3">
        <div>
          <h2 className="text-lg font-bold font-arabic">{t('listening.title')}</h2>
          <p className="text-micro text-text-secondary font-arabic">
            {t('listening.instruction')}
          </p>
        </div>
        <Badge variant="subtle" size="sm">
          <Headphones className="w-3 h-3" />
          <LtrCounter value={index + 1} total={queue.length} className="font-german" />
        </Badge>
      </div>

      <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle mb-5">
        <div className="h-full w-full rounded-full bg-primary origin-right transition-transform duration-panels ease-out" style={{ transform: `scaleX(${progressPercent / 100})` }} />
      </div>

      <StepTrail steps={LISTENING_STEPS.map((key) => t(key))} current={step} />

      {!audioAvailable && (
        <p className="mb-3 rounded-2xl border border-status-learning/40 bg-status-learning/10 p-3 text-micro font-arabic text-text-secondary">
          {t('listening.noVoice')}
        </p>
      )}

      {current && (
        <Card className="p-5 mb-4">
          <div className="text-center py-3">
            {audioAvailable ? (
              <>
                <button
                  type="button"
                  onClick={() => speak(current.german)}
                  className="w-20 h-20 rounded-full bg-primary/20 text-primary flex items-center justify-center mx-auto transition-colors"
                  aria-label={t('listening.play')}
                >
                  <Volume2 className="w-8 h-8" />
                </button>
                <div className="flex items-center justify-center gap-1 mt-1">
                  {/* V35: these two were 17px tall — below the 24px WCAG 2.5.8
                      floor, let alone the project's 44px thumb target. They are
                      text, so the hit area is padded rather than restyled. */}
                  <button
                    type="button"
                    onClick={() => speakSlow(current.german)}
                    className="inline-flex min-h-touch items-center px-3 text-micro font-arabic text-text-secondary pointer-hover:text-primary transition-colors"
                  >
                    {t('listening.slow')} 0.8x
                  </button>
                  <span className="text-text-muted" aria-hidden>
                    •
                  </span>
                  <button
                    type="button"
                    onClick={() => speak(current.german)}
                    className="inline-flex min-h-touch items-center px-3 text-micro font-arabic text-text-secondary pointer-hover:text-primary transition-colors"
                  >
                    {t('listening.again')}
                  </button>
                </div>
              </>
            ) : (
              <div className="min-h-[96px] flex flex-col items-center justify-center">
                {peekVisible && !result ? (
                  <>
                    <GermanText className="text-xl font-bold text-text-primary">{current.german}</GermanText>
                    <button
                      type="button"
                      onClick={() => setPeekVisible(false)}
                      className="mt-3 inline-flex min-h-touch items-center px-3 text-micro font-arabic text-primary pointer-hover:underline"
                    >
                      {t('listening.hideTry')}
                    </button>
                  </>
                ) : (
                  <>
                    <p className="text-xs font-arabic text-text-muted mb-3">{t('listening.hidden')} — {t('listening.fromMemory')}</p>
                    <button
                      type="button"
                      onClick={() => setPeekVisible(true)}
                      className="inline-flex min-h-touch items-center px-3 text-micro font-arabic text-primary pointer-hover:underline"
                    >
                      {t('listening.showAgain')}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {result === null ? (
            <form onSubmit={check} className="space-y-3">
              {wordBank.length > 0 && (
                <div data-testid="word-bank" dir="ltr">
                  <span className="mb-1 block text-micro font-arabic text-text-muted">
                    {t('listening.wordBank')} — {t('listening.tapToAdd')}
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {wordBank.map((word, wordIndex) => (
                      <button
                        type="button"
                        key={`${word}-${wordIndex}`}
                        onClick={() => {
                          track('word_bank_tapped', { skill: 'listening' });
                          setTyped((prev) => (prev ? `${prev} ${word}` : word));
                        }}
                        className="inline-flex min-h-touch min-w-touch items-center justify-center rounded-xl border border-border-subtle bg-surface-subtle px-2.5 py-1 font-german text-sm text-text-primary transition-colors pointer-hover:border-primary/50"
                      >
                        {word}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <input
                type="text"
                dir="ltr"
                autoFocus
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder={t('listening.typing')}
                aria-label={t('listening.heardLabel')}
                className="w-full h-12 bg-surface-subtle border border-border-subtle focus:border-primary rounded-2xl px-4 text-base font-german transition-colors"
              />
              <Button type="submit" className="w-full" disabled={!typed.trim()}>
                {t('listening.step.check')}
              </Button>
            </form>
          ) : (
            <div className="space-y-3">
              <div
                className={`flex items-start gap-2 rounded-2xl p-3 ${
                  result.verdict === 'correct'
                    ? 'bg-status-success/15 border border-status-success/40 kz-pop'
                    : result.verdict === 'close'
                      ? 'bg-status-learning/15 border border-status-learning/40'
                      : 'bg-status-error/15 border border-status-error/40 kz-shake'
                }`}
                role="status"
                aria-live="polite"
              >
                {result.verdict === 'correct' ? (
                  <CheckCircle2 className="w-4 h-4 text-status-success mt-0.5 shrink-0" />
                ) : result.verdict === 'close' ? (
                  <Sparkles className="w-4 h-4 text-status-learning mt-0.5 shrink-0" />
                ) : (
                  <XCircle className="w-4 h-4 text-status-error mt-0.5 shrink-0" />
                )}
                <div className="min-w-0">
                  <p className="text-xs font-bold font-arabic">
                    {result.verdict === 'correct'
                      ? t('listening.heardRight')
                      : t('listening.caught', { matched: result.matched, total: result.total })}
                  </p>
                  {result.missedWords.length > 0 && (
                    <p className="mt-1 text-micro font-arabic text-text-secondary">
                      {t('listening.missed')}
                      <GermanText className="font-bold text-status-error">
                        {result.missedWords.join('، ')}
                      </GermanText>
                    </p>
                  )}
                </div>
              </div>

              <div className="rounded-2xl bg-surface-subtle p-3">
                <span className="text-micro font-arabic text-text-muted block mb-1">{t('listening.fullSentence')}</span>
                <GermanText className="text-sm font-bold text-text-primary">{current.german}</GermanText>
                <p className="mt-1 text-micro font-arabic text-text-secondary">{current.translationAr}</p>
              </div>

              <Button className="w-full" onClick={next}>
                {index + 1 >= queue.length ? t('listening.showResult') : t('listening.nextSentence')}
              </Button>
            </div>
          )}
        </Card>
      )}

      <button
        onClick={onBack}
        className="inline-flex min-h-touch w-full items-center justify-center text-center text-xs font-arabic text-text-muted pointer-hover:text-text-primary transition-colors"
      >
        <RotateCcw className="w-3 h-3 inline me-1" />
        {t('listening.finish')}
      </button>
    </div>
  );
};
