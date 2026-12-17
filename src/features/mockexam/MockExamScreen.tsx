import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Clock3, Lock, Sparkles, Volume2 } from 'lucide-react';
import { GlassCard } from '@/components/glass/GlassCard';
import { GlassButton, PrimaryAction } from '@/components/glass/GlassButton';
import { GermanText } from '@/components/common/GermanText';
import { useSpeechOutput } from '@/lib/speech/useSpeechOutput';
import { workerClient, type MockExamPart, type MockStartResponse } from '@/lib/api/workerClient';
import { debriefView, estimatePracticeScore, formatPartClock, type MockPartResult } from '@/lib/mockexam/score';
import { mockPartBrief, mockPartTitle } from '@/lib/content/titles';
import { buildShareLink, buildShareText } from '@/lib/offers/share';
import { LiveConversationScreen } from '@/features/conversation/LiveConversationScreen';
import { track } from '@/lib/analytics/client';
import { useLanguage } from '@/lib/i18n/LanguageProvider';
import { readStoredUiLanguage } from '@/lib/i18n/languagePreference';
import { translate } from '@/lib/i18n/strings';
import type { SessionDebrief } from '@/lib/debrief/debrief';
import type { CEFRLevel } from '@/types/models';

/**
 * The free B1 speaking mock, end to end.
 *
 * WHAT THIS SCREEN IS NOT
 * It is not a scoring machine and it does not pretend to be an exam. It runs
 * three parts — plan together, present a topic, react to questions — on the same
 * live-conversation engine as every other scene, and afterwards shows a number
 * that is explicitly a practice estimate computed from what the learner actually
 * said. There is no pass mark anywhere, and the notice travels with the result.
 *
 * WHO DECIDES WHAT
 * `/mock/start` (before the first part) decides whether this mock is the one free
 * seat, a credit or a paid repeat, and returns the parts, the timings and what the
 * debrief may show. This screen renders that answer; it never widens it. A free
 * learner sees the estimate and the two most useful corrections, and is told how
 * many are locked — not shown a wall of errors as a bribe.
 *
 * The conversation engine borrows a scenario row for the turn's scene, but the
 * worker replaces the persona, the level and the safety category when the grant
 * verifies, so the examiner's behaviour comes from the server, not from here.
 */

/** The scene the engine borrows. The persona is overridden server-side for a mock. */
const MOCK_SCENARIO_ID = 'cafe_order';

interface PartSummary {
  result: MockPartResult;
  debrief: SessionDebrief;
}

export const MockExamScreen: React.FC = () => {
  const { t, uiLanguage } = useLanguage();
  const navigate = useNavigate();
  // Stable for the life of this screen: it is the idempotency key the server
  // replays, so a re-render or a retry must not look like a second mock.
  const sessionId = useRef(`mock_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`).current;
  const [claim, setClaim] = useState<MockStartResponse | null>(null);
  const [claimError, setClaimError] = useState<string | null>(null);
  // Bumped by the learner's retry: re-runs the claim under the SAME session id,
  // so a retry after a network drop cannot open a second mock.
  const [claimAttempt, setClaimAttempt] = useState(0);
  const [partIndex, setPartIndex] = useState(0);
  const [summaries, setSummaries] = useState<PartSummary[]>([]);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [startedAt, setStartedAt] = useState<number>(Date.now());

  const parts: MockExamPart[] = claim?.brief?.parts ?? [];
  const currentPart = parts[partIndex] ?? null;
  const finished = parts.length > 0 && partIndex >= parts.length;

  // One claim per screen. A failed claim never retries by itself: the learner is
  // shown the reason and a route to buy, not a spinner that never resolves.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const answer = await workerClient.startMock(sessionId);
      if (cancelled) return;
      if (!answer.allowed || !answer.brief || !answer.grant) {
        setClaimError(answer.message || t('mock.claimFailed'));
        return;
      }
      setClaim(answer);
      track('mock_start', { kind: answer.source || 'free' });
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, claimAttempt]);

  // The part clock. It warns and it counts; it never stops the learner talking,
  // because a mock that goes silent at zero teaches nothing.
  useEffect(() => {
    if (!currentPart || finished) return;
    setSecondsLeft(currentPart.seconds);
    setStartedAt(Date.now());
    const tick = window.setInterval(() => {
      setSecondsLeft((current) => (current === null ? null : Math.max(0, current - 1)));
    }, 1000);
    return () => window.clearInterval(tick);
  }, [currentPart, finished]);

  const handlePartComplete = useCallback(
    (summary: {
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
    }) => {
      setSummaries((previous) => [
        ...previous,
        {
          debrief: summary.debrief,
          result: {
            partIndex: partIndex + 1,
            sentencesSpoken: summary.sentencesSpoken,
            independentSentences: summary.independentSentences,
            accuracyPercent: summary.accuracyPercent,
            durationSeconds: summary.durationSeconds,
            mistakes: summary.mistakes,
          },
        },
      ]);
      track('mock_finish', { kind: `part_${partIndex + 1}` });
      setPartIndex(partIndex + 1);
    },
    [partIndex],
  );

  const estimate = useMemo(
    () =>
      estimatePracticeScore(
        summaries.map((row) => row.result),
        parts[0]?.seconds ?? 300,
        uiLanguage,
      ),
    [summaries, parts, uiLanguage],
  );

  if (claimError) {
    return (
      <MockShell titleAr={t('mock.title')} onExit={() => navigate('/paywall?from=mock')}>
        <GlassCard>
          <p className="kz-ar-body text-kz-ink">{claimError}</p>
          <div className="mt-4 flex flex-col gap-2">
            <PrimaryAction onClick={() => navigate('/paywall?from=mock')}>
              <Sparkles className="h-5 w-5" />
              <span>{t('mock.seeOptions')}</span>
            </PrimaryAction>
            <GlassButton
              onClick={() => {
                setClaimError(null);
                setClaimAttempt((attempt) => attempt + 1);
              }}
            >
              <span>{t('mock.tryAgain')}</span>
            </GlassButton>
            <GlassButton onClick={() => navigate('/app/trail')}>
              <span>{t('mock.backToPath')}</span>
            </GlassButton>
          </div>
        </GlassCard>
      </MockShell>
    );
  }

  if (!claim || !claim.grant || !parts.length) {
    return (
      <MockShell titleAr={t('mock.title')} onExit={() => navigate('/app/trail')}>
        <p className="kz-ar-caption text-kz-inkDim">{t('mock.preparing')}</p>
      </MockShell>
    );
  }

  if (finished) {
    return (
      <MockResultScreen
        claim={claim}
        summaries={summaries}
        estimate={estimate}
        onExit={() => navigate('/app/trail')}
        onOpenSubscription={() => navigate('/paywall?from=mock')}
      />
    );
  }

  return (
    <>
      <LiveConversationScreen
        key={`${sessionId}-${currentPart!.id}`}
        scenarioId={MOCK_SCENARIO_ID}
        mockPart={{
          grant: claim.grant,
          partIndex,
          openerDe: currentPart!.openerDe,
          // The topic the learner is reading, sent so the examiner discusses the
          // same one (resolved server-side against the server's topic list).
          topicId: claim.brief?.topic?.id ?? '',
        }}
        autoStartMode="real"
        examChrome={
          <ExamBanner
            part={currentPart!}
            partNumber={partIndex + 1}
            totalParts={parts.length}
            secondsLeft={secondsLeft}
          />
        }
        onBack={() => navigate('/app/trail')}
        onOpenSubscription={() => navigate('/subscription')}
        onCompleteSession={handlePartComplete}
      />
    </>
  );
};

/** The banner: which part, how long, and what it asks — in Arabic, once. */
const ExamBanner: React.FC<{
  part: MockExamPart;
  partNumber: number;
  totalParts: number;
  secondsLeft: number | null;
}> = ({ part, partNumber, totalParts, secondsLeft }) => {
  const { t, uiLanguage } = useLanguage();
  const over = secondsLeft === 0;
  return (
    <div className="relative z-10 shrink-0 border-b border-white/[0.06] bg-kz-soft-black/40 px-4 py-2 backdrop-blur-sm">
      <div className="flex items-center justify-between gap-2">
        <p className="kz-ar-micro text-primary">
          {t('mock.partOf', { current: partNumber, total: totalParts })}
        </p>
        <p
          data-testid="mock-clock"
          className={`kz-de-caption flex items-center gap-1 font-bold ${over ? 'text-primary' : 'text-kz-lavender'}`}
        >
          <Clock3 className="h-3.5 w-3.5" />
          {formatPartClock(secondsLeft ?? 0)}
        </p>
      </div>
      <p className="kz-ar-caption mt-1 text-kz-ink">{mockPartTitle(part, uiLanguage)}</p>
      <p className="kz-ar-micro mt-0.5 text-kz-inkDim">{mockPartBrief(part, uiLanguage)}</p>
      {over ? (
        <p className="kz-ar-micro mt-1 text-primary">
          {t('mock.timeUp')}
        </p>
      ) : null}
    </div>
  );
};

/**
 * The debrief.
 *
 * Free tier: the estimate, the notice and two corrections. Paid tier: every
 * correction plus the per-part breakdown and a repeat. The locked count is stated
 * rather than hidden — a learner who is told exactly what the upgrade adds can
 * decide; one who is merely told to upgrade cannot.
 */
const MockResultScreen: React.FC<{
  claim: MockStartResponse;
  summaries: PartSummary[];
  estimate: ReturnType<typeof estimatePracticeScore>;
  onExit: () => void;
  onOpenSubscription: () => void;
}> = ({ claim, summaries, estimate, onExit, onOpenSubscription }) => {
  const { t, uiLanguage } = useLanguage();
  const [shareNote, setShareNote] = useState<string | null>(null);
  const { speak } = useSpeechOutput();

  /**
   * Share the result, never a certificate.
   *
   * The text says "practice estimate" in the same words the card uses, so a
   * screenshot of the share cannot claim more than the app claims. The link
   * carries the learner's referral code and nothing else — no transcript, no
   * mistakes, no account id.
   */
  const handleShare = useCallback(async () => {
    const appUrl = typeof window !== 'undefined' ? window.location.origin : '';
    const referralCode = await workerClient
      .getReferralInfo()
      .then((info) => info?.referral_code || null)
      .catch(() => null);
    const link = buildShareLink({ appUrl, referralCode });
    const text = `${buildShareText({ appUrl, referralCode, estimate: estimate.score, level: 'B1' }, uiLanguage)} ${link}`.trim();
    track('share_click', { kind: 'mock_result', source: referralCode ? 'referral' : 'plain' });
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        await navigator.share({ title: 'Katzu', text, url: link });
        return;
      }
      await navigator.clipboard?.writeText(text);
      setShareNote(t('mock.shareCopied'));
    } catch {
      setShareNote(t('mock.shareFailed'));
    }
  }, [estimate.score]);
  const allMistakes = summaries.flatMap((row) =>
    row.result.mistakes.map((mistake) => ({
      original: mistake.original,
      corrected: mistake.corrected,
      grammarRule: mistake.grammarRule,
    })),
  );
  const view = debriefView(allMistakes, claim.debrief);
  const noticeAr = claim.brief?.noticeAr ?? '';

  useEffect(() => {
    track('debrief_view', { kind: claim.source || 'free' });
  }, [claim.source]);

  return (
    <MockShell titleAr={t('mock.resultTitle')} onExit={onExit}>
      <GlassCard>
        <p className="kz-ar-title font-bold">{t('mock.estimate')}</p>
        {estimate.score !== null ? (
          <>
            <p data-testid="mock-score" className="kz-ar-display mt-2 font-bold text-primary">
              {estimate.score}
              <span className="kz-ar-caption ms-2 text-kz-inkDim">{t('mock.outOf')}</span>
            </p>
            <p className="kz-ar-caption mt-2 text-kz-ink">{estimate.headlineAr}</p>
            <dl
              data-testid="mock-pillars"
              className="mt-3 grid grid-cols-2 gap-2 border-t border-white/[0.06] pt-3"
            >
              <div className="rounded-xl bg-white/[0.03] p-2.5">
                <dt className="kz-ar-micro text-kz-inkFaint">{t('mock.independence')}</dt>
                <dd className="kz-de-caption mt-0.5 font-bold text-kz-ink">
                  {estimate.components.independence === null ? '—' : `${estimate.components.independence}%`}
                </dd>
              </div>
              <div className="rounded-xl bg-white/[0.03] p-2.5">
                <dt className="kz-ar-micro text-kz-inkFaint">{t('mock.accuracy')}</dt>
                <dd className="kz-de-caption mt-0.5 font-bold text-kz-ink">
                  {estimate.components.accuracy === null ? '—' : `${estimate.components.accuracy}%`}
                </dd>
              </div>
              <div className="rounded-xl bg-white/[0.03] p-2.5">
                <dt className="kz-ar-micro text-kz-inkFaint">{t('mock.coverage')}</dt>
                <dd className="kz-de-caption mt-0.5 font-bold text-kz-ink">{estimate.components.coverage}%</dd>
              </div>
              <div className="rounded-xl bg-white/[0.03] p-2.5">
                <dt className="kz-ar-micro text-kz-inkFaint">{t('mock.independentTotal')}</dt>
                <dd className="kz-ar-micro mt-0.5 font-bold text-kz-ink">
                  {t('mock.independentOf', {
                    independent: estimate.totals.independent,
                    sentences: estimate.totals.sentences,
                  })}
                </dd>
              </div>
            </dl>
          </>
        ) : (
          <p className="kz-ar-caption mt-2 text-kz-inkDim">{estimate.headlineAr}</p>
        )}
        <p className="kz-ar-micro mt-3 text-kz-inkDim">{estimate.noticeAr}</p>
        {noticeAr ? <p className="kz-ar-micro mt-1 text-kz-inkFaint">{t('mock.notice')}</p> : null}
      </GlassCard>

      {summaries.length > 0 ? (
        <GlassCard data-testid="mock-parts-summary">
          <p className="kz-ar-caption font-bold">{t('mock.partsTitle')}</p>
          <ul className="mt-2 space-y-1.5">
            {summaries.map((row) => (
              <li key={row.result.partIndex} className="kz-ar-micro flex items-center justify-between text-kz-inkDim">
                <span>
                  {t('mock.partSummary', {
                    part: row.result.partIndex,
                    sentences: row.result.sentencesSpoken,
                    independent: row.result.independentSentences,
                  })}
                </span>
                {row.result.accuracyPercent !== null ? (
                  <span className="font-german font-bold text-kz-ink">{row.result.accuracyPercent}%</span>
                ) : null}
              </li>
            ))}
          </ul>
        </GlassCard>
      ) : null}

      <GlassCard>
        <p className="kz-ar-caption font-bold">{t('mock.topMistakes')}</p>
        {view.visible.length === 0 ? (
          <p className="kz-ar-caption mt-2 text-kz-inkDim">{t('mock.noMistakes')}</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {view.visible.map((mistake, index) => (
              <li key={`${index}-${mistake.original}`} className="rounded-2xl bg-white/[0.04] p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <GermanText as="span" className="block text-sm text-kz-inkDim line-through">
                      {mistake.original}
                    </GermanText>
                    <GermanText as="span" className="mt-1 block text-sm font-semibold text-primary">
                      {mistake.corrected}
                    </GermanText>
                  </div>
                  <button
                    type="button"
                    onClick={() => speak(mistake.corrected)}
                    aria-label={t('mock.listenCorrectAria')}
                    className="flex min-h-touch min-w-touch shrink-0 items-center justify-center rounded-full text-kz-lavender transition-colors pointer-hover:bg-white/5"
                  >
                    <Volume2 className="h-4 w-4" aria-hidden />
                  </button>
                </div>
                {mistake.grammarRule ? (
                  <p className="kz-ar-micro mt-1.5 text-kz-inkDim">{mistake.grammarRule}</p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {!view.full && view.lockedCount > 0 ? (
          <div className="mt-3 rounded-2xl border border-primary/30 bg-primary/10 p-3.5">
            <p className="kz-ar-micro flex items-center gap-1.5 font-semibold text-primary">
              <Lock className="h-3.5 w-3.5 shrink-0" />
              <span>
                {t('mock.locked', { count: view.lockedCount })}
              </span>
            </p>
            <p className="kz-ar-micro mt-1.5 text-kz-inkDim">
              {t('mock.examPackBody')}
            </p>
            <div className="mt-3">
              <PrimaryAction onClick={onOpenSubscription}>
                <Sparkles className="h-5 w-5" />
                <span>{t('mock.openFullReport')}</span>
              </PrimaryAction>
            </div>
          </div>
        ) : !view.full ? (
          <div className="mt-3 rounded-2xl border border-white/10 bg-white/[0.03] p-3.5">
            <p className="kz-ar-micro text-kz-inkDim">
              {t('mock.wantNewMock')}
            </p>
            <div className="mt-3">
              <PrimaryAction onClick={onOpenSubscription}>
                <Sparkles className="h-5 w-5" />
                <span>{t('mock.explorePack')}</span>
              </PrimaryAction>
            </div>
          </div>
        ) : (
          <div className="mt-3">
            <PrimaryAction onClick={onOpenSubscription}>
              <Sparkles className="h-5 w-5" />
              <span>{t('mock.bookAnother')}</span>
            </PrimaryAction>
          </div>
        )}
      </GlassCard>

      <GlassButton onClick={() => void handleShare()}>
        <span>{t('mock.share')}</span>
      </GlassButton>
      {shareNote ? <p className="kz-ar-micro text-kz-inkDim">{shareNote}</p> : null}

      <GlassButton onClick={onExit}>
        <span>{t('mock.backToPath')}</span>
      </GlassButton>
    </MockShell>
  );
};

/** The frame every mock screen shares, so the exam never borrows a chat layout. */
const MockShell: React.FC<{ titleAr: string; onExit: () => void; children: React.ReactNode }> = ({
  titleAr,
  onExit,
  children,
}) => (
  <div className="min-h-screen bg-black px-4 py-6 text-kz-ink">
    <div className="mx-auto max-w-md space-y-3">
      <div className="flex items-center justify-between">
        <h1 className="kz-ar-title min-w-0 font-bold">{titleAr}</h1>
        <button
          type="button"
          onClick={onExit}
          /* `shrink-0` + `whitespace-nowrap`: in the flex row this pill was the
             item that gave way when the Arabic title grew, so the label wrapped
             inside a 32px-tall box and «إغلاق» clipped out of its own border. */
          className="kz-ar-micro min-h-touch shrink-0 whitespace-nowrap rounded-2xl border border-white/10 px-3 py-2 text-kz-inkDim"
        >
          {translate(readStoredUiLanguage() ?? 'ar', 'mock.close')}
        </button>
      </div>
      {children}
    </div>
  </div>
);