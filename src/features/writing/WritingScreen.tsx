import React, { useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/lib/db/katzuDb';
import { workerClient } from '@/lib/api/workerClient';
import { enrolMistake } from '@/lib/srs/store';
import { WRITING_TASK_COPY, writingTaskForLevel } from '@/lib/writing/task';
import { GermanText } from '@/components/common/GermanText';
import { useLanguage } from '@/lib/i18n/LanguageProvider';
import { scenarioTitle } from '@/lib/content/titles';
import { translate } from '@/lib/i18n/strings';
import type { UiStringKey } from '@/lib/i18n/strings';
import type { UiLanguage } from '@/lib/i18n/languages';
import { KatzuMascot } from '@/components/common/KatzuMascot';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { StepTrail } from '@/components/ui/StepTrail';
import { Badge } from '@/components/ui/Badge';
import { triggerHaptic } from '@/lib/utils/haptics';
import { isProEffective } from '@/lib/utils/subscription';
import { buildWordBankFrom } from '@/lib/utils/wordBank';
import { germanNounPhrase } from '@/lib/utils/germanNoun';
import { scenarioToVocabTopic } from '@/lib/utils/scenarioVocab';
import { servedLevel } from '@/lib/entitlement/trial';
import { isEntitlementWall } from '@/lib/entitlement/codes';
import { track } from '@/lib/analytics/client';
import { ArrowLeft, CheckCircle2, PenLine, Sparkles, Volume2, XCircle } from 'lucide-react';
import { KatzuThinking } from '@/components/effects/KatzuThinking';
import { LtrCounter } from '@/components/common/LtrCounter';
import { useSpeechOutput } from '@/lib/speech/useSpeechOutput';
import type { CEFRLevel, WritingFeedback } from '@/types/models';

export interface WritingScreenProps {
  onBack: () => void;
  onOpenSubscription?: () => void;
}

/** The worker owns these limits; mirrored here only to warn before submitting. */
const MIN_CHARS = 20;
const MAX_CHARS = 900;

/** The three moves of a writing task, in order — see `StepTrail`. */
const WRITING_STEPS = ['writing.step.read', 'writing.step.write', 'writing.step.readCorrection'] as const;

const DIMENSION_LABELS: Record<string, UiStringKey> = {
  task: 'writing.dim.task',
  coherence: 'writing.dim.coherence',
  grammar: 'writing.dim.grammar',
  vocabulary: 'writing.dim.vocabulary',
};

// V31: the shared entitlement set, so this screen and the conversation agree.
// `QUOTA_UNAVAILABLE` deliberately is NOT in it — a ledger the Worker could not
// read is a glitch, and showing a paywall for it would charge the learner's
// trust for the server's bad morning.

/** Honest verdict wording: the score is a rubric total, not a certificate. */
function verdict(percent: number, language: UiLanguage): string {
  if (percent >= 85) return translate(language, 'writing.verdict.strong');
  if (percent >= 70) return translate(language, 'writing.verdict.good');
  if (percent >= 50) return translate(language, 'writing.verdict.ok');
  return translate(language, 'writing.verdict.work');
}

/**
 * Schreiben — the fourth skill, and the one that decides a B1 certificate for a
 * learner writing to a landlord, an employer or an office. The task is derived
 * from the learner's level (the worker validates it), the topic comes from the
 * scenario they are already studying, and every correction is enrolled into the
 * same review queue as the conversation corrections — so what they got wrong
 * comes back until it is right.
 */
export const WritingScreen: React.FC<WritingScreenProps> = ({ onBack, onOpenSubscription }) => {
  const { t, uiLanguage } = useLanguage();
  // The teacher's note and every correction reason come back in the learner's
  // language, so their direction and typeface follow the UI language.
  const proseDir = uiLanguage === 'ar' ? 'rtl' : 'ltr';
  const noteFont = uiLanguage === 'ar' ? 'font-arabic' : 'font-medium';
  const user = useLiveQuery(() => db.users.get('current_user'));
  const trainings = useLiveQuery(() => db.scenario_training.toArray());
  const scenarios = useLiveQuery(() => db.scenarios.toArray());
  const phrases = useLiveQuery(() => db.starter_phrases.toArray());
  const vocabulary = useLiveQuery(() => db.vocabulary.toArray());

  const [text, setText] = useState('');
  const [feedback, setFeedback] = useState<WritingFeedback | null>(null);
  const [error, setError] = useState('');
  const [paywall, setPaywall] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { speak } = useSpeechOutput();

  // The task is built at the level the server will grade it at. Sending a free
  // learner's measured level here used to mean an A2 learner could not write at
  // all: the entitlement check refuses anything but A1, and the paragraph they had
  // just composed met a paywall instead of feedback.
  const level: CEFRLevel = servedLevel(user?.cefrLevel, isProEffective(user));
  const taskType = writingTaskForLevel(level);
  const copy = WRITING_TASK_COPY[taskType];

  // The topic is the scenario the learner most recently trained, so the writing
  // task sits inside the situation they are actually preparing for.
  const scenario = useMemo(() => {
    const list = scenarios || [];
    if (!list.length) return null;
    const recent = [...(trainings || [])].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
    return list.find((item) => item.id === recent?.scenarioId) || list[0];
  }, [scenarios, trainings]);

  const targetPhrases = useMemo(() => {
    if (!scenario) return [];
    const forScenario = (phrases || []).filter((phrase) => phrase.scenario_id === scenario.id);
    const atLevel = forScenario.filter((phrase) => phrase.level === level);
    return (atLevel.length ? atLevel : forScenario).slice(0, 4).map((phrase) => phrase.german);
  }, [phrases, scenario, level]);

  // Writing has no single correct sentence to take a bank from, so it is built
  // from the scenario's own vocabulary and phrases — the words the learner would
  // actually reach for in this situation.
  const wordBank = useMemo(() => {
    const topic = scenarioToVocabTopic(scenario);
    const vocabWords = (vocabulary || [])
      .filter((word) => word.german && (!topic || word.topic === topic))
      .map((word) => germanNounPhrase(word.article, word.german));
    return buildWordBankFrom([...vocabWords, ...targetPhrases]);
  }, [vocabulary, scenario, targetPhrases]);

  const trimmedLength = text.trim().length;
  const canSubmit = trimmedLength >= MIN_CHARS && !isSubmitting;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setIsSubmitting(true);
    setError('');
    setPaywall(false);

    const result = await workerClient.checkWriting({
      text: text.trim(),
      taskType,
      cefrLevel: level,
      scenarioTitle: scenario?.title_ar || '',
      targetPhrases,
      idToken: user?.sessionToken,
    });

    if (!result.ok) {
      // The learner's text is untouched on every failure path: an AI hiccup must
      // never cost someone a paragraph they just wrote.
      setError(result.error);
      setPaywall(isEntitlementWall(result.code));
      triggerHaptic('error');
      setIsSubmitting(false);
      return;
    }

    setFeedback(result.feedback);
    triggerHaptic('success');
    setIsSubmitting(false);
    await persistResult(result.feedback);
    track('writing_completed', { skill: 'writing', count: Math.round(result.feedback.percent) });
  };

  /** Corrections become review cards and skill-practice data; nothing else is stored. */
  const persistResult = async (result: WritingFeedback) => {
    const now = Date.now();
    for (const [index, mistake] of result.mistakes.entries()) {
      const row = {
        userId: 'current_user',
        scenarioId: scenario?.id || '',
        original: mistake.original,
        corrected: mistake.corrected,
        grammarRule: mistake.ruleDe || t('writing.grammarFallback'),
        roastComment: mistake.explanationAr,
        timestamp: now,
        wasHintUsed: false,
        syncId: `writing:${now}:${index}`,
      };
      const id = await db.mistakes.add(row);
      await enrolMistake({ ...row, id }, now);
    }

    await db.skill_practice.add({
      userId: 'current_user',
      skill: 'writing',
      score: result.percent,
      at: now,
      refId: taskType,
    });

    if (user?.sessionToken) {
      // Same background sync the conversation uses, so these corrections reach the
      // coach on the learner's other devices too.
      workerClient.syncProgress(user.sessionToken).catch(() => {});
    }
  };

  const reset = () => {
    setText('');
    setFeedback(null);
    setError('');
    setPaywall(false);
  };

  if (feedback) {
    return (
      <div className="min-h-screen bg-black text-text-primary p-4 max-w-md mx-auto pb-10">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h2 className="text-lg font-bold font-arabic">{t('writing.title')}</h2>
            <p className="text-micro text-text-secondary font-arabic">{copy.formatDe}</p>
          </div>
          <Badge variant="subtle" size="sm">
            {level}
          </Badge>
        </div>

        <StepTrail steps={WRITING_STEPS.map((key) => t(key))} current={2} />

        <Card variant="hero" glow className="p-5 mb-4 text-center">
          <div className="text-3xl font-bold font-german text-primary mb-1">{feedback.percent}%</div>
          <p className="text-xs font-arabic text-text-secondary leading-relaxed">{verdict(feedback.percent, uiLanguage)}</p>
        </Card>

        <Card className="p-4 mb-4">
          <h3 className="text-xs font-bold font-arabic text-text-secondary mb-3">{t('writing.rubric', { max: feedback.maxScore })}</h3>
          <div className="space-y-2.5">
            {Object.entries(feedback.scores).map(([dimension, score]) => (
              <div key={dimension}>
                <div className="flex items-center justify-between mb-1">
                  <span className="text-micro font-arabic">{DIMENSION_LABELS[dimension] ? t(DIMENSION_LABELS[dimension]) : dimension}</span>
                  <LtrCounter value={score} total={feedback.maxScore} className="text-micro font-german text-text-secondary" />
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle">
                  <div
                    className="h-full w-full rounded-full bg-primary origin-right transition-transform duration-panels ease-out"
                    style={{ transform: `scaleX(${Math.round(((score || 0) / feedback.maxScore) * 100) / 100})` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </Card>

        {feedback.summaryAr && (
          <Card className="p-4 mb-4">
            <h3 className="text-xs font-bold font-arabic text-text-secondary mb-2">{t('writing.teacherNote')}</h3>
            <p dir={proseDir} className={`text-xs ${noteFont} leading-relaxed`}>{feedback.summaryAr}</p>
          </Card>
        )}

        {feedback.correctedDe && (
          <Card className="p-4 mb-4">
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-xs font-bold font-arabic text-text-secondary">{t('writing.corrected')}</h3>
              <button
                type="button"
                onClick={() => speak(feedback.correctedDe)}
                className="p-1.5 rounded-lg bg-surface-subtle pointer-hover:bg-primary/20 text-primary transition-colors"
                aria-label={t('writing.listenCorrected')}
              >
                <Volume2 className="w-3.5 h-3.5" />
              </button>
            </div>
            <GermanText className="text-sm leading-relaxed">{feedback.correctedDe}</GermanText>
          </Card>
        )}

        {feedback.mistakes.length > 0 && (
          <Card className="p-4 mb-4">
            <h3 className="text-xs font-bold font-arabic text-text-secondary mb-3">
              {t('writing.mistakesBack')}
            </h3>
            <ul className="space-y-3">
              {feedback.mistakes.map((mistake, index) => (
                <li key={index} className="rounded-2xl bg-surface-subtle p-3">
                  <div className="flex items-start gap-2">
                    <XCircle className="w-3.5 h-3.5 text-status-error mt-0.5 shrink-0" />
                    <span className="text-xs font-german line-through text-text-muted" dir="ltr">
                      {mistake.original}
                    </span>
                  </div>
                  <div className="flex items-start gap-2 mt-1">
                    <CheckCircle2 className="w-3.5 h-3.5 text-status-success mt-0.5 shrink-0" />
                    <span className="text-xs font-german text-text-primary" dir="ltr">
                      {mistake.corrected}
                    </span>
                  </div>
                  <p dir={proseDir} className={`mt-2 text-micro ${noteFont} text-text-secondary leading-relaxed`}>
                    {mistake.ruleDe && <span className="text-status-learning">{mistake.ruleDe} — </span>}
                    {mistake.explanationAr}
                  </p>
                </li>
              ))}
            </ul>
          </Card>
        )}

        <div className="flex gap-2">
          <Button variant="secondary" className="flex-1" onClick={reset}>
            <PenLine className="w-4 h-4" /> {t('writing.writeAgain')}
          </Button>
          <Button className="flex-1" onClick={onBack}>
            <ArrowLeft className="w-4 h-4" /> {t('writing.back')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-black text-text-primary p-4 max-w-md mx-auto pb-28">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h2 className="text-lg font-bold font-arabic">{t('writing.screenTitle')}</h2>
          <p className="text-micro text-text-secondary font-arabic">
            {t('writing.tagline1')} — {t('writing.tagline2')}
          </p>
        </div>
        <KatzuMascot name="practice" className="w-14 h-14 object-contain" />
      </div>

      <Card className="p-4 mb-4">
        <div className="flex items-center gap-2 mb-2">
          <Badge variant="primary" size="sm">
            {t(copy.titleKey)}
          </Badge>
          <span className="text-micro font-german text-text-muted">{copy.formatDe}</span>
        </div>
        <p className="text-xs font-arabic leading-relaxed mb-2">{t(copy.briefKey)}</p>
        {scenario && (
          <p className="text-micro font-arabic text-text-secondary">
            {t('writing.topic')} <span className="text-text-primary">{scenarioTitle(scenario, uiLanguage)}</span>
          </p>
        )}
      </Card>

      {targetPhrases.length > 0 && (
        <Card className="p-4 mb-4">
          <h3 className="text-micro font-bold font-arabic text-text-secondary mb-2">
            {t('writing.phrases')} — {t('writing.phrasesHint')}
          </h3>
          <ul className="space-y-1">
            {targetPhrases.map((phrase) => (
              <li key={phrase} className="text-xs font-german text-text-primary" dir="ltr">
                {phrase}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <form onSubmit={handleSubmit}>
        <StepTrail steps={WRITING_STEPS.map((key) => t(key))} current={isSubmitting ? 1 : trimmedLength ? 1 : 0} />
        <Card className="p-4 mb-4">
          {wordBank.length > 0 && (
            <div data-testid="word-bank" dir="ltr" className="mb-3">
              <span className="mb-1 block text-micro font-arabic text-text-muted">
                {t('writing.wordBank')} — {t('writing.tapToAdd')}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {wordBank.map((word, wordIndex) => (
                  <button
                    type="button"
                    key={`${word}-${wordIndex}`}
                    onClick={() => {
                      track('word_bank_tapped', { skill: 'writing' });
                      setText((prev) => (prev ? `${prev} ${word}` : word));
                    }}
                    className="inline-flex min-h-touch min-w-touch items-center justify-center rounded-xl border border-border-subtle bg-surface-subtle px-2.5 py-1 font-german text-sm text-text-primary transition-colors pointer-hover:border-primary/50"
                  >
                    {word}
                  </button>
                ))}
              </div>
            </div>
          )}
          {/* A placeholder is not a label: it vanishes the moment there is text,
              so the field ends up unnamed. `aria-label` keeps it announced. The
              German copy matches GuidedPracticeScreen — informal "du", one
              ellipsis glyph. */}
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            dir="ltr"
            rows={7}
            maxLength={MAX_CHARS}
            aria-label={t('writing.writeLabel')}
            placeholder="Schreibe hier auf Deutsch…"
            className="w-full resize-y bg-surface-subtle border border-border-subtle focus:border-primary rounded-2xl p-3 text-base font-german leading-relaxed transition-colors"
          />
          <div className="flex items-center justify-between mt-2">
            <LtrCounter value={trimmedLength} total={MAX_CHARS} className={`text-micro font-german ${trimmedLength >= MIN_CHARS ? 'text-text-muted' : 'text-status-learning'}`} />
            {trimmedLength < MIN_CHARS && (
              <span className="text-micro font-arabic text-text-muted">
                {t('writing.minChars', { count: MIN_CHARS - trimmedLength })}
              </span>
            )}
          </div>
        </Card>

        {error && (
          <div className="mb-4 rounded-2xl border border-status-error/40 bg-status-error/10 p-3" role="alert">
            <p className="text-micro font-arabic text-text-secondary leading-relaxed">{error}</p>
            {paywall && onOpenSubscription && (
              <Button size="sm" className="mt-2" onClick={onOpenSubscription}>
                <Sparkles className="w-3.5 h-3.5" /> {t('writing.upgrade')}
              </Button>
            )}
          </div>
        )}

        <Button type="submit" className="w-full" disabled={!canSubmit}>
          {isSubmitting ? (
            <>
              <KatzuThinking size={20} layout="inline" /> {t('writing.correcting')}
            </>
          ) : (
            <>
              <PenLine className="w-4 h-4" /> {t('writing.submit')}
            </>
          )}
        </Button>
      </form>

      <p className="mt-3 text-micro font-arabic text-text-muted text-center leading-relaxed">
        {t('writing.note')}
      </p>
    </div>
  );
};
