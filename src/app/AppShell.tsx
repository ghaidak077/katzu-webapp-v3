import React, { Suspense, useMemo, useState, useEffect } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Navigate, Route, Routes, useLocation, useNavigate, useParams } from 'react-router-dom';
import { db, initializeDatabaseSeed, seedArrivalTopUps, wipeUserScopedData } from '@/lib/db/katzuDb';
import { suppressInvalidReviewItems } from '@/lib/srs/store';
import { applyRendererTier, useRendererTier } from '@/lib/design/rendererTier';
import { workerClient } from '@/lib/api/workerClient';
import { needsOnboarding } from '@/lib/onboarding/preferences';
import { isGuidedHomeEnabled } from '@/lib/flags/guidedHome';
import { resolveOpeningScenarioId } from '@/lib/journey/opening';
import { reconcileEntitlement } from '@/lib/entitlement/reconcile';
import { useOnlineStatus } from '@/lib/utils/onlineStatus';
import { useT } from '@/lib/i18n/LanguageProvider';
import { useLanguageProfileSync } from '@/lib/i18n/useLanguageProfileSync';
import { legalPageUrl } from '@/lib/utils/links';
import { setHapticsEnabled } from '@/lib/utils/haptics';
import { latestRecoverableSession, summaryFromSession, type RecoveredSummary } from '@/features/report/recover';
import { isDevBuild } from '@/lib/utils/env';
import { DAILY_MINUTE_CHOICES, type DailyMinuteChoice } from '@/types/models';
import { RouteFallback } from '@/components/common/RouteFallback';
import { WelcomeScreen } from '@/features/auth/WelcomeScreen';
import { SignInScreen } from '@/features/auth/SignInScreen';
import { PracticeLockSheet } from '@/features/journey/PracticeLockSheet';
import { usePracticeLock, type PracticeLock } from '@/features/journey/usePracticeLock';
import { nextPlanStep, type SessionPlan } from '@/lib/units/progress';
import { isCheckpointScenario, unitForScenario } from '@/lib/units/units';

/**
 * The app shell: every route except the landing page.
 *
 * A7 split this out of `src/App.tsx` because the landing page was waiting on it.
 * The entry used to hold the whole router, which meant a stranger arriving at `/`
 * downloaded, parsed and RUN the signed-in shell's opening work — the Dexie/
 * IndexedDB seed, `suppressInvalidReviewItems`, and three content fetches — behind
 * a full-screen "جاري التحقق من الحساب" gate before the first paint of the page
 * they came for. Measured on the built output: the entry chunk was 516 KB
 * (167 KB gzip) and held the db layer, the API client, the review engine and the
 * marketing page in one file.
 *
 * Now the entry holds the landing page and nothing else, and this module is a
 * dynamic import that arrives when a route actually needs it. Nothing about the
 * gate, the seed order or the redirect rules changed: the same `user` live query,
 * the same `isAuthLoading` flag, the same public-path list. Only WHERE they run
 * changed — they run for the app, not for the poster.
 */
const SubscriptionRedemptionScreen = React.lazy(() =>
  import('@/features/auth/SubscriptionRedemptionScreen').then((m) => ({ default: m.SubscriptionRedemptionScreen })),
);
const MockExamScreen = React.lazy(() =>
  import('@/features/mockexam/MockExamScreen').then((m) => ({ default: m.MockExamScreen })),
);
const PaywallScreen = React.lazy(() =>
  import('@/features/offers/PaywallScreen').then((m) => ({ default: m.PaywallScreen })),
);
const DeletionRequestScreen = React.lazy(() =>
  import('@/features/settings/DeletionRequestScreen').then((m) => ({ default: m.DeletionRequestScreen })),
);
const TrailScreen = React.lazy(() =>
  import('@/features/trail/TrailScreen').then((m) => ({ default: m.TrailScreen })),
);
const ScenarioDetailScreen = React.lazy(() =>
  import('@/features/study/ScenarioDetailScreen').then((m) => ({ default: m.ScenarioDetailScreen })),
);
const StudyScreen = React.lazy(() =>
  import('@/features/study/StudyScreen').then((m) => ({ default: m.StudyScreen })),
);
const QuizScreen = React.lazy(() =>
  import('@/features/quiz/QuizScreen').then((m) => ({ default: m.QuizScreen })),
);
const LiveConversationScreen = React.lazy(() =>
  import('@/features/conversation/LiveConversationScreen').then((m) => ({ default: m.LiveConversationScreen })),
);
const SessionReportScreen = React.lazy(() =>
  import('@/features/report/SessionReportScreen').then((m) => ({ default: m.SessionReportScreen })),
);
const PracticeScreen = React.lazy(() =>
  import('@/features/practice/PracticeScreen').then((m) => ({ default: m.PracticeScreen })),
);
const GrammarSectionScreen = React.lazy(() =>
  import('@/features/grammar/GrammarSectionScreen').then((m) => ({ default: m.GrammarSectionScreen })),
);
const ProgressScreen = React.lazy(() =>
  import('@/features/progress/ProgressScreen').then((m) => ({ default: m.ProgressScreen })),
);
const ProfileSettingsScreen = React.lazy(() =>
  import('@/features/settings/ProfileSettingsScreen').then((m) => ({ default: m.ProfileSettingsScreen })),
);
const ReviewScreen = React.lazy(() =>
  import('@/features/review/ReviewScreen').then((m) => ({ default: m.ReviewScreen })),
);
const PlacementScreen = React.lazy(() =>
  import('@/features/placement/PlacementScreen').then((m) => ({ default: m.PlacementScreen })),
);
const ListeningScreen = React.lazy(() =>
  import('@/features/listening/ListeningScreen').then((m) => ({ default: m.ListeningScreen })),
);
const WritingScreen = React.lazy(() =>
  import('@/features/writing/WritingScreen').then((m) => ({ default: m.WritingScreen })),
);
const CoachScreen = React.lazy(() =>
  import('@/features/coach/CoachScreen').then((m) => ({ default: m.CoachScreen })),
);
const AskKatzuScreen = React.lazy(() =>
  import('@/features/ask/AskKatzuScreen').then((m) => ({ default: m.AskKatzuScreen })),
);
const OnboardingScreen = React.lazy(() =>
  import('@/features/onboarding/OnboardingScreen').then((m) => ({ default: m.OnboardingScreen })),
);
// Katzu V2 screens (Journey Home → Story → Guided Practice → Live → Debrief).
const JourneyHomeScreen = React.lazy(() =>
  import('@/features/journey/JourneyHomeScreen').then((m) => ({ default: m.JourneyHomeScreen })),
);
const StorySetupScreen = React.lazy(() =>
  import('@/features/journey/StorySetupScreen').then((m) => ({ default: m.StorySetupScreen })),
);
const GuidedPracticeScreen = React.lazy(() =>
  import('@/features/journey/GuidedPracticeScreen').then((m) => ({ default: m.GuidedPracticeScreen })),
);
// The partner programme's signed-in half: the learner's own link, created on
// first visit. The marketing half stays on the site at `/affiliate`.
const PartnersScreen = React.lazy(() =>
  import('@/features/partners/PartnersScreen').then((m) => ({ default: m.PartnersScreen })),
);
// Development-only design-system page; never registered in a production build.
const DesignSystemScreen = isDevBuild
  ? React.lazy(() => import('@/features/dev/DesignSystemScreen').then((m) => ({ default: m.DesignSystemScreen })))
  : null;
// The reviewer's page for translated copy: every string beside the Arabic it must
// mean. Registered only in development, like the design system above.
const I18nReviewScreen = isDevBuild
  ? React.lazy(() => import('@/features/dev/I18nReviewScreen').then((m) => ({ default: m.I18nReviewScreen })))
  : null;

// Navigation & Icons
import { Map, Dumbbell, BarChart3, User, ClipboardList, ArrowLeft, Lock } from 'lucide-react';
import { GlassButton } from '@/components/glass/GlassButton';

export type NavigationTab = 'Trail' | 'Practice' | 'Progress' | 'Profile';

/**
 * The signed-in shell, mounted for every path except `/`.
 *
 * It stays mounted across route changes inside itself, which is what keeps the
 * seed from re-running and what keeps the just-finished session's summary alive
 * between `/scenario/:id/live` and `/session-report`.
 */
export function AppShell() {
  const navigate = useNavigate();
  const location = useLocation();
  // The app's own language, and the two-way mirror to the signed-in profile.
  // Nothing else in this shell needs to know: each screen asks `useT()` itself.
  const t = useT();
  useLanguageProfileSync();
  const [sessionSummary, setSessionSummary] = useState<any>(() => {
    try {
      const stored = sessionStorage.getItem('katzu_session_summary');
      return stored ? JSON.parse(stored) : null;
    } catch {
      return null;
    }
  });
  const [isAuthLoading, setIsAuthLoading] = useState(true);

  const user = useLiveQuery(() => db.users.get('current_user'));
  const isOnline = useOnlineStatus();
  const reconciledRef = React.useRef(false);

  /**
   * The Practice/Progress lock.
   *
   * It lives HERE, above the routes, and not inside one of them: a locked route
   * replaces its own URL with the home screen, and a sheet mounted inside that
   * route would be unmounted by the very navigation it triggered. One state, one
   * sheet, whichever route asked for it.
   */
  const lock = usePracticeLock();

  // B4c: resolve the renderer tier once and publish it as a root class, so the
  // glass material can drop blur/saturation/grain on constrained devices.
  const rendererTier = useRendererTier();
  useEffect(() => {
    applyRendererTier(rendererTier);
  }, [rendererTier]);

  // Haptics fire from event handlers and cannot await a database read, so the
  // learner's switch is mirrored into the helper once here and whenever it
  // changes. Absent means ON — only an explicit `false` mutes the device.
  useEffect(() => {
    if (user === undefined) return;
    setHapticsEnabled(user?.hapticsEnabled !== false);
  }, [user?.hapticsEnabled, user]);

  // Initialize database seed on first load and fetch latest scenarios from Cloudflare
  useEffect(() => {
    let isMounted = true;

    initializeDatabaseSeed()
      .then(() => seedArrivalTopUps())
      // Hide any stored item that fails the answerability contract (V28 Stage 1B);
      // idempotent, and it never deletes learner data.
      .then(() => suppressInvalidReviewItems())
      .then(() => {
        if (!isMounted) return;
        /*
         * The three content refreshes are next-open work, not first-paint work:
         * nothing on screen waits for them, and started at once they compete with
         * the first taps for the same main thread and bandwidth. They run when the
         * main thread is idle (with a timeout so a busy device still gets them),
         * which keeps the front door fast without ever leaving the cache stale.
         */
        const refreshContent = () => {
          if (!isMounted) return;
          workerClient.fetchScenarios();
          workerClient.fetchVocabulary();
          workerClient.fetchGrammar();
        };
        const idle = (window as Window & { requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
        if (typeof idle === 'function') idle(refreshContent, { timeout: 4000 });
        else setTimeout(refreshContent, 1200);
      })
      .catch((error) => {
        console.warn('Database initialization error:', error);
      })
      .finally(() => {
        if (isMounted) {
          setIsAuthLoading(false);
        }
      });

    return () => {
      isMounted = false;
    };
  }, []);

  // Google sign in is essential: enforce authentication before accessing main tabs or learning sessions
  useEffect(() => {
    if (!isAuthLoading && user !== undefined && !user.isLoggedIn && !isPublicPath(location.pathname)) {
      const hasCompletedOnboarding = localStorage.getItem('katzu_onboarding_completed');
      navigate(hasCompletedOnboarding ? '/signin' : '/welcome', { replace: true });
    }
  }, [user, location.pathname, isAuthLoading, navigate]);

  // B2: ask the server what this account is entitled to, once per open.
  //
  // The local Pro flag is written by sign-in and by redemption and by nothing
  // else, so a learner who paid on one device, or whose subscription the server
  // stopped honouring, kept the old answer until they signed in again. This is
  // the reconciliation: the endpoint the sign-in path already trusts, now also
  // asked on every open. Silent by design — nobody needs to be told their
  // subscription was re-read — and it writes nothing unless the answer differs
  // (see `reconcileEntitlement` for why an unanswered question must leave the row
  // exactly as it was).
  //
  // Placed ABOVE the `!isAuthResolved` early return on purpose: a hook after a
  // conditional return changes the hook count between renders, and React answers
  // that with the error boundary instead of the screen.
  useEffect(() => {
    if (reconciledRef.current || isAuthLoading || user === undefined || user.isLoggedIn !== true || !isOnline) return;
    reconciledRef.current = true;
    void (async () => {
      try {
        const status = await workerClient.checkSubscriptionStatus();
        const current = await db.users.get('current_user');
        const patch = reconcileEntitlement(status, current);
        if (patch) await db.users.update('current_user', patch);
      } catch {
        // An unanswered question is not a change of plan: leave the row as it is.
      }
    })();
  }, [isAuthLoading, user, isOnline]);

  const isAuthResolved = !isAuthLoading && user !== undefined;
  const isAuthenticated = user?.isLoggedIn === true;

  /**
   * The two doors a stranger can stand at without a database.
   *
   * `/welcome` and `/delete-account` read nothing from IndexedDB to paint, so
   * they must not queue behind the first-run seed — measured on production, a
   * cold `/welcome` painted nothing until the seed finished, which is the exact
   * screen where a stranger decides whether to stay. Everything else keeps the
   * gate: a signed-in route genuinely needs the `current_user` row to know who
   * is asking.
   */
  const frontDoor = location.pathname === '/welcome' || location.pathname === '/delete-account';

  if (!frontDoor && !isAuthResolved) {
    return (
      <div
        className="min-h-screen bg-black text-text-primary flex items-center justify-center"
        role="status"
        aria-live="polite"
      >
        <span className="font-arabic text-text-secondary">{t('shell.checkingAccount')}</span>
      </div>
    );
  }

  // Sign out handler
  const handleSignOut = async () => {
    try { await workerClient.signOutSession(); } catch { /* best-effort */ }
    await wipeUserScopedData();
    setSessionSummary(null);
    navigate('/signin');
  };

  return (
    // `overflow-x-clip` contains purely decorative bleed (the ambient BorderBeam
    // halo is drawn `inset: -30px`, i.e. deliberately larger than its card) so a
    // glow can never widen the document and add a horizontal scrollbar. Measured
    // before the fix: /app/trail and /dev/system reported scrollWidth 325 at a
    // 320px viewport and 394 at 390 — the halo, not any control. `clip` is used
    // rather than `hidden` so no scroll container is created.
    <div className="min-h-screen bg-black text-text-primary flex flex-col justify-between overflow-x-clip">
      {/* Active Screen View */}
      <main className="flex-1 w-full">
        {/* A lazily-loaded route shows this while its code arrives. Without a
            fallback React unmounts the tree and the learner sees a blank page. */}
        <Suspense fallback={<RouteFallback />}>
          <Routes>
            <Route
              path="/welcome"
              element={
                <WelcomeScreen
                  onGoToSignIn={(mode) => navigate(`/signin${mode === 'signup' ? '?mode=signup' : ''}`)}
                />
              }
            />
            <Route path="/signin" element={<SignInRoute />} />
            <Route path="/onboarding" element={<OnboardingRoute />} />
            <Route path="/subscription" element={<SubscriptionRoute />} />
            {/* B4: the priced offer. Every number comes from `/pricing`. */}
            <Route path="/paywall" element={<PaywallRoute />} />
            {/* B3: the one free B1 speaking mock. The SERVER decides what this account may
                run; the route only requires a session, because `/mock/start`
                authenticates on its own and every answer is shown honestly. */}
            <Route
              path="/mock"
              element={isAuthenticated ? <MockExamScreen /> : <Navigate to="/signin" replace />}
            />
            <Route path="/placement" element={<PlacementRoute />} />
            {/* Katzu V2 episode: Journey Home → Story → Guided Practice → Live → Debrief.
                `/app/library` keeps the pre-V2 trail reachable for browsing every
                scenario and level; it is navigation, not the daily mission. */}
            <Route path="/app/library" element={<ScenarioLibraryRoute />} />
            <Route path="/scenario/:scenarioId/story" element={<StoryRoute />} />
            <Route path="/scenario/:scenarioId/practice" element={<GuidedPracticeRoute />} />
            {isDevBuild && DesignSystemScreen && (
              <Route path="/dev/system" element={<DesignSystemScreen />} />
            )}
            {isDevBuild && I18nReviewScreen && (
              <Route path="/dev/i18n" element={<I18nReviewScreen />} />
            )}
            <Route path="/app/grammar" element={<GrammarRoute />} />
            <Route path="/app/review" element={<ReviewRoute lock={lock} />} />
            <Route path="/app/listen" element={<ListeningRoute />} />
            <Route path="/app/write" element={<WritingRoute />} />
            <Route path="/app/coach" element={<CoachRoute />} />
            <Route path="/app/ask" element={<AskRoute />} />
            <Route path="/app" element={<Navigate to="/app/trail" replace />} />
            <Route path="/app/:tab" element={<MainTabsRoute onSignOut={handleSignOut} lock={lock} />} />
            <Route path="/main" element={<Navigate to="/app/trail" replace />} />
            <Route path="/main/:tab" element={<MainTabsRoute onSignOut={handleSignOut} lock={lock} />} />
            <Route path="/scenario/:scenarioId" element={<ScenarioRoute />} />
            <Route path="/scenario/:scenarioId/study" element={<StudyRoute />} />
            <Route path="/scenario/:scenarioId/quiz" element={<QuizRoute />} />
            <Route path="/scenario/:scenarioId/live" element={<LiveRoute onComplete={(summary) => {
              setSessionSummary(summary);
              try {
                sessionStorage.setItem('katzu_session_summary', JSON.stringify(summary));
              } catch {}
              navigate('/session-report');
            }} />} />
            <Route path="/session-report" element={<ReportRoute summary={sessionSummary} onLoadSummary={setSessionSummary} />} />
            {/* C1: erasure that does not depend on still holding a session. */}
            <Route path="/delete-account" element={<DeletionRequestScreen />} />
            {/* The partner link needs the account, so it requires a session — unlike
                `/delete-account`, whose whole point is to work without one. */}
            <Route
              path="/partners"
              element={isAuthenticated ? <PartnersScreen /> : <Navigate to="/signin" replace />}
            />
            {/* `/` used to be the marketing landing page; that now lives on the
                separate site, so an unknown route (including `/`) goes straight
                into the app, or to the front door when signed out. */}
            <Route
              path="*"
              element={
                <Navigate
                  to={
                    isAuthenticated
                      ? '/app/trail'
                      : localStorage.getItem('katzu_onboarding_completed')
                        ? '/signin'
                        : '/welcome'
                  }
                  replace
                />
              }
            />
          </Routes>
        </Suspense>
      </main>
    </div>
  );
}

export function isPublicPath(pathname: string) {
  // `/` is the entry and is public so the shell itself decides where a visitor
  // goes (app, sign-in or welcome) instead of bouncing them back to `/`. The
  // marketing/trust pages and the demo lesson used to be listed here; they now
  // live on website.katzuai.com and old URLs are redirected there by
  // `public/_redirects`, so the SPA never sees them.
  //
  // `/delete-account` is here for the same reason the page exists: the seed gives
  // EVERY first-time visitor a `current_user` row with `isLoggedIn: false`, so the
  // guard below treated the erasure link as a protected route and bounced a
  // signed-out learner to `/welcome` — the one person it was written for (a lost
  // token, a wiped device, someone asking on another's behalf). The reachability
  // is now pinned by `e2e/deletionRequest.spec.ts`, which loads the page with no
  // session at all.
  return (
    pathname === '/' ||
    pathname === '/welcome' ||
    pathname === '/signin' ||
    pathname === '/delete-account'
  );
}

function SignInRoute() {
  const navigate = useNavigate();
  const mode = new URLSearchParams(useLocation().search).get('mode');
  return (
    <SignInScreen
      initialMode={mode === 'signup' ? 'signup' : 'signin'}
      onBack={() => navigate('/welcome')}
      onSuccess={async () => {
        try {
          localStorage.setItem('katzu_onboarding_completed', 'true');
        } catch {}
        // Anything the visitor practised in the public demo becomes real study
        // evidence here — the studied scenario and its review cards, and nothing
        // else (no unverifiable demo score).
        try {
          const { consumeDemoProgress } = await import('@/lib/demo/migration');
          await consumeDemoProgress();
        } catch {}

        const user = await db.users.get('current_user');
        // A new learner answers the four onboarding questions first; only then
        // does the placement check run, so the questions are never what blocks
        // the first lesson.
        if (needsOnboarding(user)) {
          navigate('/onboarding', { replace: true });
          return;
        }
        // A3: sign-in always lands on the mission. The placement check is offered
        // later (the debrief card / the Trail prompt), never forced on the way in —
        // so the path is landing → sign-in → two questions → first mission.
        navigate('/app/trail', { replace: true });
      }}
    />
  );
}

function OnboardingRoute() {
  const navigate = useNavigate();
  const user = useLiveQuery(() => db.users.get('current_user'));
  const mode = new URLSearchParams(useLocation().search).get('mode') === 'edit' ? 'edit' : 'first_run';

  // Onboarding is a signed-in surface: a visitor who lands here directly is sent
  // to sign-in with the intent preserved by the template's usual path.
  // `undefined` means the read has not resolved yet (the shell above already
  // waited for the seed to write the row), never "signed out" — treating the two
  // the same bounced every learner who opened this route directly.
  if (user === undefined) return null;
  if (!user.isLoggedIn) return <Navigate to="/signin?mode=signup" replace />;

  return (
    <OnboardingScreen
      mode={mode}
      initial={{
        primaryGoal: user.primaryGoal ?? null,
        arrivalStatus: user.arrivalStatus ?? null,
        previousGerman: user.previousGerman ?? null,
        // Prefill only when the stored number is genuinely one of the offered
        // choices; an old value like 15 is shown as an unanswered question
        // rather than silently rounded to a guess.
        dailyMinutes: (DAILY_MINUTE_CHOICES as readonly number[]).includes(user.dailyGoalMinutes)
          ? (user.dailyGoalMinutes as DailyMinuteChoice)
          : null,
        targetDateKind: user.targetDateKind ?? null,
        targetDate: user.targetDate ?? null,
        weeklyGoalDays: user.weeklyGoalDays || 5,
      }}
      onBack={() => navigate(mode === 'edit' ? '/app/profile' : '/welcome')}
      onDone={(choice) => {
        if (mode === 'edit') {
          navigate('/app/profile', { replace: true });
          return;
        }
        // A3: never auto-route to /placement. `choice` stays in the signature for
        // the shared screen API, but first-run always lands on the mission.
        void choice;
        if (!isGuidedHomeEnabled()) {
          navigate('/app/trail', { replace: true });
          return;
        }
        /*
         * The first-session chain (step 2): preferences → the first episode's
         * Story screen, not the home screen.
         *
         * Home was an honest destination and a poor one: a learner who has just
         * answered two questions is shown a card and asked to tap it, which is
         * the decision they came to the app to avoid. The hop removes that tap
         * and nothing else — the same three screens, in the same order.
         *
         * Which scene, resolved rather than assumed. The arrival episode is seeded on
         * every launch, but an install whose cache predates that fixture — or one
         * whose seed was interrupted — has no `scenarios` row for it, and
         * navigating to a missing id would open Story Setup on «لم نجد هذا
         * المشهد» for the exact learner this hop exists for. `resolveOpeningScenarioId`
         * holds that decision: the arrival when present, else the first scene in
         * the journey order, else nothing (and home, as today).
         *
         * Everything read here is local: the shell has already finished seeding
         * before any route renders, so this works offline and cannot hang on a
         * request. A failed read is not a broken chain — it is today's route.
         */
        void (async () => {
          try {
            const openingId = resolveOpeningScenarioId(await db.scenarios.toArray());
            if (openingId) {
              /*
               * Two navigations, on purpose — and the second one PUSHES.
               *
               * Sign-in already replaced the history entry with /onboarding, so a
               * replace-to-story would leave the episode with no in-app screen
               * under it: the system back gesture would return to /signin (or out
               * of the app, on a cold open), which is the worst place to send a
               * learner mid-episode. Replacing the onboarding entry with the home
               * route and pushing the episode on top gives back exactly one
               * sensible answer: the home screen.
               *
               * Both calls land in one tick, so React paints the story, not a
               * flash of home in between.
               */
              navigate('/app/trail', { replace: true });
              navigate(`/scenario/${encodeURIComponent(openingId)}/story`);
              return;
            }
          } catch {
            // An unreadable cache is a reason to keep today's destination, never
            // to strand the learner between two screens.
          }
          navigate('/app/trail', { replace: true });
        })();
      }}
    />
  );
}

/**
 * The offer, then the code.
 *
 * `/subscription` shows the priced offer (server prices, plainly stated limits)
 * and opens the existing redemption screen inside it, so buying and redeeming
 * stay one path and the code format stays untouched.
 */
function SubscriptionRoute() {
  const navigate = useNavigate();
  return (
    <SubscriptionRedemptionScreen
      onBack={() => navigate('/app/trail')}
      onSuccess={() => navigate('/app/trail')}
      onGoToSignIn={() => navigate('/signin')}
      onOpenMock={() => navigate('/mock')}
      onOpenPaywall={() => navigate('/paywall')}
    />
  );
}

function PaywallRoute() {
  const navigate = useNavigate();
  return <PaywallScreen />;
}

/**
 * The review queue opens with the same first conversation the tabs wait for.
 *
 * A typed `/app/review` on day 0 lands on the home screen with the sheet open:
 * the route is replaced (not pushed), so the Back gesture answers with the
 * screen the learner came from instead of bouncing between the review and the
 * home screen forever.
 */
function ReviewRoute({ lock }: { lock: PracticeLock }) {
  const navigate = useNavigate();

  useEffect(() => {
    if (lock.locked) lock.show();
  }, [lock.locked, lock.show]);

  if (lock.locked) {
    return <Navigate to="/app/trail" replace />;
  }
  return <ReviewScreen onBack={() => navigate('/app/trail')} />;
}

function PlacementRoute() {
  const navigate = useNavigate();
  return <PlacementScreen onDone={() => navigate('/app/trail', { replace: true })} />;
}

function ListeningRoute() {
  const navigate = useNavigate();
  return <ListeningScreen onBack={() => navigate('/app/practice')} />;
}

function WritingRoute() {
  const navigate = useNavigate();
  return (
    <WritingScreen
      onBack={() => navigate('/app/practice')}
      onOpenSubscription={() => navigate('/subscription')}
    />
  );
}

function CoachRoute() {
  const navigate = useNavigate();
  return (
    <CoachScreen
      onBack={() => navigate('/app/practice')}
      onStartReview={() => navigate('/app/review')}
    />
  );
}

function AskRoute() {
  const navigate = useNavigate();
  return (
    <AskKatzuScreen
      onBack={() => navigate('/app/practice')}
      onOpenSubscription={() => navigate('/subscription')}
    />
  );
}

function GrammarRoute() {
  const navigate = useNavigate();
  return (
    <GrammarSectionScreen
      onBack={() => navigate('/app/trail')}
      onOpenScenario={(scenarioId) =>
        navigate(`/scenario/${encodeURIComponent(scenarioId)}/story`)
      }
    />
  );
}

function MainTabsRoute({ onSignOut, lock }: { onSignOut: () => Promise<void>; lock: PracticeLock }) {
  const navigate = useNavigate();
  const t = useT();
  const { tab = 'trail' } = useParams();
  const activeTab = toNavigationTab(tab);

  /**
   * Practice and Progress stay closed until the first conversation is finished.
   *
   * One fact (`lock.locked`), read in three places: the tap, the URL and the
   * tab's own look. A learner who types the route must land on the same screen
   * as a learner who taps the tab — otherwise the lock is a suggestion.
   */
  const tabLocked = lock.locked && (activeTab === 'Practice' || activeTab === 'Progress');

  const setTab = (nextTab: NavigationTab) => {
    if (lock.locked && (nextTab === 'Practice' || nextTab === 'Progress')) {
      lock.show();
      return;
    }
    navigate(`/app/${nextTab.toLowerCase()}`);
  };

  // A typed `/app/practice` (or `/app/progress`) on day 0: the URL is replaced
  // by the home screen and the sheet says why.
  useEffect(() => {
    if (tabLocked) lock.show();
  }, [tabLocked, lock.show]);

  return (
    <>
      {tabLocked && <Navigate to="/app/trail" replace />}
      {activeTab === 'Trail' && (
        <JourneyHomeScreen
          onStartMission={(scenarioId) =>
            navigate(`/scenario/${encodeURIComponent(scenarioId)}/story`)
          }
          onOpenReview={() => navigate('/app/review')}
          onOpenSubscription={() => navigate('/subscription')}
          onOpenLibrary={() => navigate('/app/library')}
          onOpenOnboarding={() => navigate('/onboarding?mode=edit')}
          onOpenGrammar={() => navigate('/app/grammar')}
          /* The guided home's «المزيد» gathers the Practice tab's three skills, so
             the same routes the tab's screen owns are reachable from the sheet. */
          onOpenListening={() => navigate('/app/listen')}
          onOpenWriting={() => navigate('/app/write')}
          onOpenCoach={() => navigate('/app/coach')}
        />
      )}
      {activeTab === 'Practice' && !tabLocked && (
        <PracticeScreen
          onOpenListening={() => navigate('/app/listen')}
          onOpenWriting={() => navigate('/app/write')}
          onOpenCoach={() => navigate('/app/coach')}
          onOpenAsk={() => navigate('/app/ask')}
          onOpenReview={() => navigate('/app/review')}
          onOpenMock={() => navigate('/mock')}
        />
      )}
      {activeTab === 'Progress' && !tabLocked && (
        <ProgressScreen
          onOpenScenario={(scenarioId) =>
            navigate(`/scenario/${encodeURIComponent(scenarioId)}/study`)
          }
          onOpenReview={() => navigate('/app/review')}
        />
      )}
      {activeTab === 'Profile' && (
        <ProfileSettingsScreen
          onOpenSubscription={() => navigate('/subscription')}
          onSignOut={onSignOut}
          onGoToSignIn={() => navigate('/signin')}
          onOpenTrustPage={(page) => window.location.assign(legalPageUrl(page))}
          onOpenPlacement={() => navigate('/placement')}
          onOpenPreferences={() => navigate('/onboarding?mode=edit')}
        />
      )}
      {/* The tab bar is a BAR, not a floating pill: full-bleed along the bottom
          edge, one hairline divider along its top, and the blur reading the
          content that scrolls underneath. A floating pill inside a page that is
          also a stack of cards made the bar compete with the content for the
          same "card" role; a flat bar is the edge of the screen, which is what a
          navigation surface is. The active tab is named; the rest keep their
          icons and a micro label, muted. */}
      <nav
        data-testid="app-tabbar"
        className="fixed bottom-0 start-0 end-0 z-40 mx-auto max-w-md border-t border-kz-line bg-kz-black/85 backdrop-blur-xl"
      >
        <div className="flex items-stretch gap-1 px-1 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-1.5">
          <TabButton tabKey="Trail" active={activeTab === 'Trail'} onClick={() => setTab('Trail')} icon={<Map />} label={t('nav.trail')} />
          <TabButton tabKey="Practice" active={activeTab === 'Practice'} onClick={() => setTab('Practice')} icon={<Dumbbell />} label={t('nav.practice')} locked={lock.locked} />
          <TabButton tabKey="Progress" active={activeTab === 'Progress'} onClick={() => setTab('Progress')} icon={<BarChart3 />} label={t('nav.progress')} locked={lock.locked} />
          <TabButton tabKey="Profile" active={activeTab === 'Profile'} onClick={() => setTab('Profile')} icon={<User />} label={t('nav.profile')} />
        </div>
      </nav>
      {/* The lock sheet is a SIBLING of the nav, never a child of the bar: it
          would be laid out inside the flex row as a fifth segment, and it is
          outside the nav's own box so it can never be clipped by the tab bar's
          safe-area padding. */}
      <PracticeLockSheet isOpen={lock.open} onClose={lock.hide} />
    </>
  );
}

/**
 * One tab.
 *
 * A locked tab keeps the SAME icon and the SAME inactive ink — it is not
 * dimmed, because a dimmed control reads as "broken" and this one is not: it
 * opens an explanation. The lock is a small badge in the corner, `aria-hidden`
 * (the name says it in words), and the button is `aria-disabled` rather than
 * `disabled`, because it is still operable — it opens the sheet.
 *
 * The active tab is the accent, icon and label both; the others keep a muted
 * icon with their name as a micro label. Labels are never dropped from the DOM:
 * a bar of four unlabelled glyphs asks a learner to memorise a legend, and this
 * app's targets are people reading Arabic for the first time in a new country.
 */
function TabButton({ tabKey, active, onClick, icon, label, locked = false }: { tabKey: string; active: boolean; onClick: () => void; icon: React.ReactNode; label: string; locked?: boolean }) {
  const t = useT();
  return (
    <button
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      aria-disabled={locked ? 'true' : undefined}
      aria-label={locked ? t('nav.lockedHint', { label }) : undefined}
      className={`relative flex min-h-control flex-1 flex-col items-center justify-center gap-1 rounded-chip px-2 transition-colors duration-fast ease-out pointer-hover:bg-kz-ink/5 ${
        active ? 'text-kz-lavender' : 'text-kz-inkFaint'
      }`}
    >
      {React.cloneElement(icon as React.ReactElement<{ className?: string }>, {
        className: `w-5 h-5 ${active ? 'stroke-[2.5]' : ''}`,
      })}
      <span className="font-arabic text-micro leading-none">{label}</span>
      {locked && (
        <span
          aria-hidden="true"
          data-testid={`tab-lock-${tabKey}`}
          className="absolute end-1 top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-kz-black/60 text-kz-inkFaint"
        >
          <Lock className="h-2.5 w-2.5" />
        </span>
      )}
    </button>
  );
}

function toNavigationTab(tab: string): NavigationTab {
  const normalized = tab.toLowerCase();
  if (normalized === 'practice') return 'Practice';
  if (normalized === 'progress') return 'Progress';
  if (normalized === 'profile') return 'Profile';
  return 'Trail';
}

function StoryRoute() {
  const navigate = useNavigate();
  const { scenarioId = 'cafe_order' } = useParams();
  return (
    <StorySetupScreen
      scenarioId={scenarioId}
      onBack={() => navigate('/app/trail')}
      onStart={() => navigate(`/scenario/${encodeURIComponent(scenarioId)}/practice`)}
    />
  );
}

function GuidedPracticeRoute() {
  const navigate = useNavigate();
  const { scenarioId = 'cafe_order' } = useParams();
  return (
    <GuidedPracticeScreen
      scenarioId={scenarioId}
      onBack={() => navigate(`/scenario/${encodeURIComponent(scenarioId)}/story`)}
      onReady={(context) => navigate(`/scenario/${encodeURIComponent(scenarioId)}/live`, { state: { practiceContext: context } })}
      onDeepPractice={() => navigate(`/scenario/${encodeURIComponent(scenarioId)}/study`)}
    />
  );
}

/** The pre-V2 trail, kept as the scenario/level library. */
function ScenarioLibraryRoute() {
  const navigate = useNavigate();
  return (
    <TrailScreen
      onSelectScenario={(id) => navigate(`/scenario/${encodeURIComponent(id)}/story`)}
      onOpenSubscription={() => navigate('/subscription')}
      onOpenReview={() => navigate('/app/review')}
      onOpenOnboarding={() => navigate('/onboarding?mode=edit')}
    />
  );
}

function ScenarioRoute() {
  const navigate = useNavigate();
  const { scenarioId = 'cafe_order' } = useParams();
  return (
    <ScenarioDetailScreen
      scenarioId={scenarioId}
      onBack={() => navigate('/app/trail')}
      onStartStudy={() => navigate(`/scenario/${encodeURIComponent(scenarioId)}/study`)}
      onStartQuiz={() => navigate(`/scenario/${encodeURIComponent(scenarioId)}/quiz`)}
      onStartConversation={() => navigate(`/scenario/${encodeURIComponent(scenarioId)}/live`)}
    />
  );
}

function StudyRoute() {
  const navigate = useNavigate();
  const { scenarioId = 'cafe_order' } = useParams();
  return <StudyScreen scenarioId={scenarioId} onBack={() => navigate(`/scenario/${encodeURIComponent(scenarioId)}`)} onProceedToQuiz={() => navigate(`/scenario/${encodeURIComponent(scenarioId)}/quiz`)} />;
}

function QuizRoute() {
  const navigate = useNavigate();
  const { scenarioId = 'cafe_order' } = useParams();
  return <QuizScreen scenarioId={scenarioId} onBack={() => navigate(`/scenario/${encodeURIComponent(scenarioId)}`)} onProceedToConversation={() => navigate(`/scenario/${encodeURIComponent(scenarioId)}/live`)} />;
}

function LiveRoute({ onComplete }: { onComplete: (summary: any) => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { scenarioId = 'cafe_order' } = useParams();
  const state = location.state as { practiceContext?: { vocabulary?: unknown; grammarId?: unknown } } | null;
  const practiceContext = state?.practiceContext;
  const vocabularyContext = Array.isArray(practiceContext?.vocabulary)
    ? practiceContext.vocabulary
        .filter((word): word is string => typeof word === 'string')
        .slice(0, 12)
        .map((word) => word.slice(0, 80))
    : [];
  const grammarId = typeof practiceContext?.grammarId === 'string' && /^[a-z0-9_]{1,80}$/i.test(practiceContext.grammarId)
    ? practiceContext.grammarId
    : undefined;
  return <LiveConversationScreen scenarioId={scenarioId} vocabularyContext={vocabularyContext} grammarId={grammarId} onChooseTopic={(id) => navigate(`/scenario/${encodeURIComponent(id)}`)} onBack={() => navigate(`/scenario/${encodeURIComponent(scenarioId)}`)} onOpenSubscription={() => navigate('/subscription')} onCompleteSession={onComplete} />;
}

/**
 * The debrief, or an honest absence of one.
 *
 * V31: this used to `<Navigate to="/app/trail" replace />` the moment the
 * in-memory summary was gone, which is what a refresh, a discarded PWA tab or a
 * window closed inside the 3.2 s gap between the last turn and the navigation
 * all looked like. The reward simply disappeared. Now the summary is rebuilt
 * from the `sessions` and `mistakes` rows the app already owns, and if there is
 * genuinely nothing to rebuild the learner is TOLD that — with a way forward —
 * rather than dropped on the home screen wondering what they did wrong.
 */
function ReportRoute({ summary, onLoadSummary }: { summary: any; onLoadSummary: (summary: any) => void }) {
  const navigate = useNavigate();
  const [recovered, setRecovered] = useState<RecoveredSummary | null>(null);
  const [looked, setLooked] = useState(Boolean(summary));

  useEffect(() => {
    if (summary) return;
    let cancelled = false;
    try {
      const stored = sessionStorage.getItem('katzu_session_summary');
      if (stored) {
        onLoadSummary(JSON.parse(stored));
        return;
      }
    } catch {
      /* a corrupt copy is not worth a crash — fall through to the rebuild */
    }
    void (async () => {
      try {
        const [sessions, mistakes] = await Promise.all([db.sessions.toArray(), db.mistakes.toArray()]);
        if (cancelled) return;
        const latest = latestRecoverableSession(sessions);
        const rebuilt = latest ? summaryFromSession(latest, mistakes, sessions) : null;
        if (!cancelled) {
          setRecovered(rebuilt);
          setLooked(true);
        }
      } catch {
        if (!cancelled) setLooked(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [summary, onLoadSummary]);

  const plan = useMemo<SessionPlan | null>(() => {
    try {
      const raw = sessionStorage.getItem('katzu_session_plan');
      return raw ? (JSON.parse(raw) as SessionPlan) : null;
    } catch {
      return null;
    }
  }, []);

  const active = summary || recovered;
  const nextStep = active ? nextPlanStep(plan, active.scenarioId) : undefined;
  const activeUnit = active ? unitForScenario(active.scenarioId) : undefined;
  const testOutScenarioId = activeUnit?.scenarioIds.find(
    (scenarioId) => isCheckpointScenario(scenarioId) && scenarioId !== active?.scenarioId,
  );

  const report = (payload: any, fromRecovered = false) => (
    <SessionReportScreen
      summary={payload}
      fromRecovered={fromRecovered}
      nextStep={
        nextStep?.scenarioId
          ? { scenarioId: nextStep.scenarioId, titleAr: nextStep.titleAr }
          : undefined
      }
      testOutScenarioId={testOutScenarioId}
      onContinueSession={(scenarioId) => navigate(`/scenario/${scenarioId}/story`)}
      onEaseAnswer={(ease) => {
        void db.users.update('current_user', { lastSessionEase: ease, updatedAt: Date.now() });
      }}
      onReturnToTrail={() => navigate('/app/trail')}
      onOpenReview={() => navigate('/app/review')}
      onOpenSubscription={() => navigate('/subscription')}
      onOpenScenario={(scenarioId) => navigate(`/scenario/${scenarioId}/story`)}
      onOpenPlacement={() => navigate('/placement')}
    />
  );

  if (summary) return report(summary);
  if (recovered) return report(recovered, true);
  if (!looked) return <RouteFallback />;
  return <NoSavedReportScreen onReturnToTrail={() => navigate('/app/trail')} />;
}

/**
 * Nothing to rebuild. Said plainly, with the one action that helps — the same
 * rule every empty state in this app already follows: cause, then next step.
 */
function NoSavedReportScreen({ onReturnToTrail }: { onReturnToTrail: () => void }) {
  const t = useT();
  return (
    <div className="min-h-screen bg-black text-kz-ink flex flex-col justify-center items-center gap-5 px-6 text-center font-arabic">
      <div className="w-16 h-16 rounded-3xl bg-surface-card border border-border-subtle flex items-center justify-center">
        <ClipboardList className="w-8 h-8 text-kz-lavender" aria-hidden />
      </div>
      <div className="space-y-2 max-w-sm">
        <h1 className="text-xl font-bold">{t('shell.noReportTitle')}</h1>
        <p className="text-sm text-kz-inkFaint leading-relaxed">{t('shell.noReportBody')}</p>
      </div>
      <GlassButton variant="primary" fullWidth onClick={onReturnToTrail} className="max-w-sm justify-center">
        <span className="font-arabic">{t('shell.startScene')}</span>
        <ArrowLeft className="w-4 h-4" aria-hidden />
      </GlassButton>
    </div>
  );
}
