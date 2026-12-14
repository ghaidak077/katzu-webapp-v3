import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/lib/db/katzuDb';
import { getConversationConsent, setConversationConsent } from '@/lib/api/conversationConsent';
import { isProEffective } from '@/lib/utils/subscription';
import { useSpeechOutput } from '@/lib/speech/useSpeechOutput';
import { haptic, setHapticsEnabled } from '@/lib/utils/haptics';
import { KatzuMascot } from '@/components/common/KatzuMascot';
import { LtrCounter } from '@/components/common/LtrCounter';
import { Card } from '@/components/ui/Card';
import { CollapsibleSection } from '@/components/ui/CollapsibleSection';
import { isDebugLabelEnabled, setDebugLabelEnabled } from '@/lib/conversation/debugLabel';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Modal } from '@/components/ui/Modal';
import {
  Volume2,
  Sparkles,
  LogOut,
  Sliders,
  Vibrate,
  Check,
  Edit2,
  Gift,
  Copy,
  Share2,
  Users,
  ScrollText,
  Download,
  Trash2,
  CalendarPlus,
} from 'lucide-react';
import { buildExamReminderIcs, reminderFileName } from '@/lib/reminder/ics';
import {
  currentReminderSubscription,
  disableDailyReminder,
  enableDailyReminder,
  pushSupported,
} from '@/lib/push/dailyReminder';
import type { CEFRLevel, MemoryPatternEntity, SarcasmLevel } from '@/types/models';
import { workerClient } from '@/lib/api/workerClient';
import { clearMemoryPatterns, deleteMemoryPattern, listMemoryPatterns, rebuildMemoryPatterns } from '@/lib/memory/patterns';
import { PersonalFactsCard } from './PersonalFactsCard';
import { LanguagePreferences } from './LanguagePreferences';
import {
  arrivalCopy,
  describeLearnerLevel,
  goalCopy,
  targetDateCopy,
} from '@/lib/onboarding/preferences';
import { isAnalyticsOptedOut, setAnalyticsOptOut } from '@/lib/analytics/client';
import { track } from '@/lib/analytics/client';
import { absoluteXpProgress, rankFor } from '@/lib/progress/ranks';
import { arCount } from '@/lib/i18n/arabicCount';
import type { UiStringKey } from '@/lib/i18n/strings';
import { LOG_ENTRY_NOM } from '@/lib/i18n/countForms';
import { useLanguage } from '@/lib/i18n/LanguageProvider';
import {
  clearDiagnostics,
  copyDiagnostics,
  downloadDiagnostics,
  formatDiagnosticsText,
  getDiagnostics,
  subscribeDiagnostics,
} from '@/lib/utils/diagnostics';

export interface ProfileSettingsScreenProps {
  onOpenSubscription: () => void;
  onSignOut: () => void;
  onGoToSignIn?: () => void;
  onOpenTrustPage?: (page: 'privacy' | 'terms' | 'contact') => void;
  onOpenPlacement?: () => void;
  /** Opens the preference editor (goal, arrival, daily time, target date). */
  onOpenPreferences?: () => void;
}

export const ProfileSettingsScreen: React.FC<ProfileSettingsScreenProps> = ({
  onOpenSubscription,
  onSignOut,
  onOpenTrustPage,
  onOpenPlacement,
  onOpenPreferences,
}) => {
  const navigate = useNavigate();
  const { t, uiLanguage } = useLanguage();
  const user = useLiveQuery(() => db.users.get('current_user'));
  const [showEditName, setShowEditName] = useState(false);
  const [newName, setNewName] = useState(user?.displayName || '');
  const [referralInfo, setReferralInfo] = useState<Awaited<ReturnType<typeof workerClient.getReferralInfo>>>(null);
  const [referralLoading, setReferralLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [memoryRows, setMemoryRows] = useState<MemoryPatternEntity[] | null>(null);
  const [diagnosticsText, setDiagnosticsText] = useState('');
  const [diagnosticsCopied, setDiagnosticsCopied] = useState(false);
  const [logCount, setLogCount] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [exportDone, setExportDone] = useState(false);
  // The hidden debug label: seven taps on the version line reveal the switch.
  // Off unless the device already has it on — never on by default.
  const [versionTaps, setVersionTaps] = useState(0);
  const [debugLabelOn, setDebugLabelOn] = useState(() => isDebugLabelEnabled());
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleteStatus, setDeleteStatus] = useState<'idle' | 'deleting' | 'success' | 'error'>('idle');
  const [deleteError, setDeleteError] = useState('');
  const [analyticsOff, setAnalyticsOff] = useState(() => isAnalyticsOptedOut());
  // Conversation review is opt-in and lives on the server (KV grant), not on the
  // device: `null` means the status could not be read, and the toggle stays
  // neutral rather than claiming a consent the server never recorded.
  const [reviewConsent, setReviewConsent] = useState<{ available: boolean; granted: boolean } | null>(null);
  const [consentSaving, setConsentSaving] = useState(false);
  const [consentError, setConsentError] = useState('');
  // Daily reminder. `null` means the device has not answered yet, so the switch
  // stays neutral instead of claiming a state it has not read.
  const [pushOn, setPushOn] = useState<boolean | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushError, setPushError] = useState('');

  // The reminder lives on the device (a PushSubscription), not in Dexie: reading
  // the subscription is the only honest source for whether it is on.
  useEffect(() => {
    let cancelled = false;
    currentReminderSubscription()
      .then((subscription) => {
        if (!cancelled) setPushOn(Boolean(subscription));
      })
      .catch(() => {
        if (!cancelled) setPushOn(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * Turn the daily reminder on or off.
   *
   * The browser permission prompt must come from this tap, so the whole flow
   * hangs off the click: prompt → subscribe → store on the server. If the server
   * refuses, the local subscription is removed again, so the switch can never
   * show ON for a reminder nothing will send.
   */
  const handleToggleReminder = async () => {
    if (pushBusy || pushOn === null) return;
    setPushBusy(true);
    setPushError('');
    if (pushOn) {
      await disableDailyReminder();
      setPushOn(false);
    } else {
      const result = await enableDailyReminder(uiLanguage);
      if (result.ok) {
        setPushOn(true);
        haptic('success');
      } else {
        setPushOn(false);
        setPushError(
          result.reason === 'denied'
            ? t('profile.push.denied')
            : result.reason === 'unsupported'
              ? t('profile.push.unsupported')
              : t('profile.push.error'),
        );
      }
    }
    setPushBusy(false);
  };

  const levelInfo = describeLearnerLevel(user, uiLanguage);
  // Rank lives on the profile, not on the path: the path answers «what do I do
  // now?», and a second progression system beside the CEFR journey made the
  // learner compare two numbers that were not comparable. Text and bar share one
  // calculation, so «900 / 1500 XP» can never sit above a bar that disagrees.
  const rankProgress = rankFor(user?.totalXp ?? 0);
  const xpProgress = absoluteXpProgress(user?.totalXp ?? 0);

  useEffect(() => {
    let isMounted = true;
    workerClient.getReferralInfo().then((info) => {
      if (isMounted) {
        setReferralInfo(info);
        setReferralLoading(false);
      }
    });
    getConversationConsent(workerClient).then((state) => {
      if (isMounted) setReviewConsent(state);
    });
    return () => { isMounted = false; };
  }, []);

  const handleToggleReviewConsent = async () => {
    if (!reviewConsent?.available || consentSaving) return;
    const next = !reviewConsent.granted;
    setConsentSaving(true);
    setConsentError('');
    const result = await setConversationConsent(workerClient, next);
    setConsentSaving(false);
    if (!result.ok) {
      // Never flip the switch on a failed write: an opt-out that quietly failed
      // would leave the stored text in place while the learner believes it gone.
      setConsentError(
        next
          ? t('profile.consent.saveError')
          : t('profile.consent.withdrawError'),
      );
      haptic('error');
      return;
    }
    haptic(next ? 'success' : 'tap');
    setReviewConsent({ available: reviewConsent.available, granted: result.granted });
  };

  // Keep the diagnostics count live without re-rendering on every log line.
  useEffect(() => {
    setLogCount(getDiagnostics().length);
    return subscribeDiagnostics(() => setLogCount(getDiagnostics().length));
  }, []);

  const handleCopyDiagnostics = async () => {
    const ok = await copyDiagnostics();
    if (ok) {
      setDiagnosticsCopied(true);
      setTimeout(() => setDiagnosticsCopied(false), 2000);
    }
  };

  const handleDownloadDiagnostics = () => {
    downloadDiagnostics();
  };

  const handleToggleDiagnostics = () => {
    const next = !showDiagnostics;
    setShowDiagnostics(next);
    if (next) setDiagnosticsText(formatDiagnosticsText());
  };

  const handleCopyReferral = async () => {
    if (!referralInfo?.referral_code) return;
    const shareText = t('profile.referral.shareText', { code: referralInfo.referral_code });
    try {
      if (navigator.share) {
        await navigator.share({ title: t('profile.referral.shareTitle'), text: shareText });
      } else {
        await navigator.clipboard.writeText(shareText);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }
    } catch {
      try {
        await navigator.clipboard.writeText(shareText);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } catch {}
    }
  };

  const { speak } = useSpeechOutput({ speed: user?.speechSpeed || 1.0 });

  const handleUpdateSpeed = async (speed: number) => {
    await db.users.update('current_user', { speechSpeed: speed });
    speak(
      speed === 1.0
        ? 'Das ist die normale Sprechgeschwindigkeit.'
        : 'Das ist die langsame Sprechgeschwindigkeit.'
    );
  };

  /**
   * The haptics switch. Turning it ON taps once, so the learner feels what they
   * just chose; turning it OFF stays silent, because that is what they asked
   * for. The module flag is updated immediately — the database write is for the
   * next launch.
   */
  const handleUpdateHaptics = async (on: boolean) => {
    await db.users.update('current_user', { hapticsEnabled: on, updatedAt: Date.now() });
    setHapticsEnabled(on);
    if (on) haptic('tap');
  };

  const handleUpdateSarcasm = async (level: SarcasmLevel) => {
    await db.users.update('current_user', { sarcasmLevel: level });
  };

  /** The placement result is an estimate, not a verdict — the learner always overrides it. */
  const handleUpdateLevel = async (level: CEFRLevel) => {
    await db.users.update('current_user', { cefrLevel: level, updatedAt: Date.now() });
  };

  // --- Long memory (V21 Phase 3): the learner can SEE and DELETE everything
  // the app remembers about them. Patterns are derived views, so deleting one
  // hides it until the next rebuild only if its source is gone — an honest
  // caveat printed on the card. ---
  const handleOpenMemory = async () => {
    await rebuildMemoryPatterns();
    setMemoryRows(await listMemoryPatterns());
  };

  const handleDeleteMemoryPattern = async (patternId: string) => {
    await deleteMemoryPattern(patternId);
    setMemoryRows(await listMemoryPatterns());
  };

  const handleClearMemory = async () => {
    await clearMemoryPatterns();
    setMemoryRows([]);
  };

  const handleUpdateProfession = async (profession: 'medical' | 'tech' | 'other') => {
    await db.users.update('current_user', { profession, updatedAt: Date.now() });
  };

  const handleSaveName = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    await db.users.update('current_user', { displayName: newName.trim() });
    setShowEditName(false);
  };

  // --- Data export (Phase 4): server-held data as a readable JSON download ---
  const handleExportData = async () => {
    setExporting(true);
    setExportDone(false);
    try {
      const ok = await workerClient.exportUserData();
      setExportDone(ok);
      if (ok) setTimeout(() => setExportDone(false), 3000);
    } finally {
      setExporting(false);
    }
  };

  // --- Account deletion (Phase 3): irreversible, explicit, retryable on failure ---
  const handleDeleteAccount = async () => {
    setDeleteStatus('deleting');
    setDeleteError('');
    const result = await workerClient.deleteAccount();
    if (result.success) {
      setDeleteStatus('success');
      // Server sessions revoked + cloud data deleted; wipe local and return to sign-in.
      setTimeout(() => onSignOut(), 1500);
    } else {
      setDeleteStatus('error');
      setDeleteError(result.message || t('profile.delete.error'));
      // The one place in this screen that may buzz strongly: a real failure of an
      // irreversible action, where the learner must look again.
      haptic('error');
    }
  };

  /**
   * The reminder as a download.
   *
   * No push server and no VAPID keys yet (both deferred), so the app hands the
   * learner a calendar file instead of promising a notification it cannot
   * deliver. It is the learner's own date, at their own time, in their own
   * calendar — and it stops mattering the day after.
   */
  const handleDownloadReminder = () => {
    const ics = buildExamReminderIcs({
      targetDate: Number(user?.targetDate),
      reminderTime: user?.preferredReminderTime,
      titleAr: t('profile.reminder.title', {
        kind: targetDateCopy(user?.targetDateKind || 'exam', uiLanguage),
      }),
      descriptionAr: t('profile.reminder.description'),
      uid: `katzu-${user?.id || 'me'}`,
    });
    if (!ics) return;
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = reminderFileName();
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
    track('share_click', { kind: 'ics_reminder' });
  };

  const deleteWord = t('profile.delete.word');
  const diagnosticsCount =
    uiLanguage === 'ar'
      ? arCount(logCount, LOG_ENTRY_NOM)
      : t('profile.diagnostics.count', { count: logCount });

  return (
    <div className="min-h-screen bg-black text-text-primary p-4 max-w-md mx-auto relative pb-28">
      {/* V32: 29 flat controls with no grouping. Three sections, folded by
          default: identity and subscription stay open because that is what
          people open this screen for; everything else is one tap away and says
          what it contains while folded. */}
      <CollapsibleSection title={t('profile.section.account.title')} hint={t('profile.section.account.hint')} defaultOpen>
      {/* Profile Card Banner */}
      <Card variant="hero" className="p-5 mb-6 relative overflow-hidden border border-primary/30 flex items-center justify-between shadow-glow-purple">
        <div className="max-w-[70%]">
          <div className="flex items-center gap-2 mb-1">
            <h2 className="text-xl font-bold font-arabic leading-tight">
              {user?.displayName || t('profile.defaultName')}
            </h2>
            <button
              onClick={() => {
                setNewName(user?.displayName || '');
                setShowEditName(true);
              }}
              aria-label={t('profile.editName')}
              className="p-1 min-h-touch min-w-touch flex items-center justify-center text-text-muted pointer-hover:text-primary transition-colors"
            >
              <Edit2 className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
          <div className="text-xs text-text-secondary mb-3 flex items-center gap-1.5 flex-wrap">
            <span>{user?.email || user?.googleAccountEmail || t('profile.googleAccount')}</span>
            <span className="text-micro px-1.5 py-0.5 rounded-full bg-status-success/20 text-status-success font-bold">
              {t('profile.googleConnected')}
            </span>
          </div>

          <Badge variant={isProEffective(user) ? 'success' : 'primary'} size="sm">
            {isProEffective(user) ? t('profile.proActive') : t('profile.freePlan')}
          </Badge>
        </div>
        <KatzuMascot name="profile_card" className="w-20 h-20 object-contain" />
      </Card>

      {/* Rank and XP — moved here from the path. Read as one absolute fraction
          of the ladder («900 / 1500 XP») with the bar filled from the same
          percent, so the number and the line always tell the same story.
          2026-11-19: hidden at 0 XP. "بذرة كَاتْزُو 0 / 250" and "الرتبة 1 من 6"
          on a learner who has not spoken yet is a scoreboard with nothing on it —
          the first session's own report is what should introduce the ladder. */}
      {(user?.totalXp ?? 0) > 0 && (
      <Card className="p-4 mb-6" data-testid="profile-rank-card">
        <div className="flex items-center gap-3">
          <KatzuMascot name="peace" className="h-10 w-10 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline justify-between gap-2">
              <span className="truncate font-arabic text-sm font-bold text-text-primary">
                {t(`rank.${rankProgress.rank.id}` as UiStringKey)}
              </span>
              <span className="shrink-0 whitespace-nowrap font-arabic text-micro text-text-secondary">
                <span dir="ltr">
                  <LtrCounter value={xpProgress.xp} total={xpProgress.target} /> XP
                </span>
              </span>
            </div>
            <div
              className="mt-2 h-[7px] w-full overflow-hidden rounded-full bg-surface-subtle"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={xpProgress.percent}
              aria-label={t('profile.xpProgress')}
            >
              <div
                className="h-full w-full origin-right rounded-full bg-primary transition-transform duration-panels ease-out motion-reduce:transition-none"
                style={{ transform: `scaleX(${xpProgress.percent / 100})` }}
              />
            </div>
            <p className="mt-1.5 font-arabic text-micro text-text-muted">
              {t('profile.rankOf', { rank: rankProgress.rankNumber, total: rankProgress.totalRanks })}
            </p>
          </div>
        </div>
      </Card>
      )}

      {/* Subscription Upgrade Card */}
      {!isProEffective(user) && (
        <Card
          onClick={onOpenSubscription}
          className="p-4 mb-6 bg-gradient-to-r from-primary/20 via-surface-card to-surface-card border border-primary/40 cursor-pointer flex items-center justify-between shadow-glow-purple"
        >
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-fill text-on-fill flex items-center justify-center">
              <Sparkles className="w-5 h-5" />
            </div>
            <div>
              <div className="text-sm font-bold font-arabic text-primary">{t('profile.upgrade.title')}</div>
              <div className="text-xs text-text-secondary">{t('profile.upgrade.body')}</div>
            </div>
          </div>
          <span className="text-xs font-bold font-arabic text-primary">{t('profile.upgrade.cta')}</span>
        </Card>
      )}
      </CollapsibleSection>

      <CollapsibleSection title={t('profile.section.learning.title')} hint={t('profile.section.learning.hint')}>
      {/* The language matrix: app language (Arabic / English / Indonesian) and the
          course (German today, Dutch once its content ships). First in this
          section because it changes how every sentence below is read. */}
      <LanguagePreferences />

      {/* Learning preferences — the answers that steer the daily mission. */}
      <Card className="p-4 mb-6 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sliders className="w-5 h-5 text-primary" />
            <div className="text-sm font-bold font-arabic">{t('profile.prefs.title')}</div>
          </div>
          {onOpenPreferences && (
            <button
              onClick={onOpenPreferences}
              className="text-xs font-arabic font-bold text-primary pointer-hover:underline min-h-[44px] px-2"
            >
              {t('profile.prefs.edit')}
            </button>
          )}
        </div>
        <div className="space-y-1.5 text-xs font-arabic text-text-secondary">
          <p>
            {t('profile.prefs.goal', {
              goal: user?.primaryGoal
                ? goalCopy(user.primaryGoal, uiLanguage).labelAr
                : t('profile.prefs.undecided'),
            })}
          </p>
          <p>
            {t('profile.prefs.arrival', {
              status: user?.arrivalStatus
                ? arrivalCopy(user.arrivalStatus, uiLanguage)
                : t('profile.prefs.undecided'),
            })}
          </p>
          <p>{t('profile.prefs.daily', { minutes: user?.dailyGoalMinutes ?? 15 })}</p>
          {user?.targetDate && user.targetDateKind && (
            <>
              <p>
                {t('profile.prefs.targetDate', {
                  kind: targetDateCopy(user.targetDateKind, uiLanguage),
                  date: new Date(user.targetDate).toLocaleDateString(uiLanguage === 'ar' ? 'ar' : uiLanguage),
                })}
              </p>
              {/* B6: the reminder is a file the learner owns. There is no push
                  server yet (VAPID keys are deferred), so the app offers a
                  calendar entry and does not pretend to speak at the learner. */}
              <button
                type="button"
                onClick={handleDownloadReminder}
                className="kz-ar-micro mt-1 inline-flex items-center gap-1 rounded-xl border border-white/10 px-3 py-2 text-text-secondary min-h-touch"
              >
                <CalendarPlus className="w-3.5 h-3.5" />
                <span>{t('profile.prefs.reminderCta')}</span>
              </button>
            </>
          )}
          <p className="text-text-muted">{levelInfo.detailAr}</p>
        </div>
        {!user?.onboardingCompletedAt && (
          <p className="text-micro font-arabic text-status-learning leading-relaxed">
            {t('profile.prefs.incomplete')}
          </p>
        )}
      </Card>

      {/* Referral Program Card */}
      <Card className="p-4 mb-6 space-y-3 border border-status-learning/40">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Gift className="w-5 h-5 text-status-learning" />
            <div className="text-sm font-bold font-arabic">{t('profile.referral.title')}</div>
          </div>
          <Badge variant="learning" size="sm">{t('profile.referral.badge')}</Badge>
        </div>
        <p className="text-micro text-text-muted leading-relaxed">
          {t('profile.referral.body')}
        </p>

        {referralLoading ? (
          <div className="h-10 rounded-xl bg-surface-subtle animate-pulse" />
        ) : referralInfo?.referral_code ? (
          <div className="flex items-center gap-2">
            <div className="flex-1 h-10 flex items-center justify-center rounded-xl bg-black border border-border-subtle font-mono text-sm tracking-widest text-status-learning select-all" dir="ltr">
              {referralInfo.referral_code}
            </div>
            <button
              onClick={handleCopyReferral}
              className="h-10 px-3 flex items-center gap-1.5 rounded-xl bg-primary/20 border border-primary text-primary text-xs font-bold font-arabic pointer-hover:bg-primary/30 transition-colors"
            >
              {copied ? <Check className="w-4 h-4" /> : <Share2 className="w-4 h-4" />}
              {copied ? t('profile.referral.copied') : t('profile.referral.share')}
            </button>
          </div>
        ) : (
          <div className="text-micro text-text-muted">{t('profile.referral.loadError')}</div>
        )}

        {!referralLoading && referralInfo && (
          <div className="flex items-center gap-4 text-xs font-arabic text-text-secondary">
            <span className="flex items-center gap-1">
              <Users className="w-3.5 h-3.5 text-primary" />
              {t('profile.referral.verified', { count: referralInfo.verified_referrals })}
            </span>
            {referralInfo.pending_referrals > 0 && (
              <span>{t('profile.referral.pending', { count: referralInfo.pending_referrals })}</span>
            )}
            {referralInfo.total_reward_months > 0 && (
              <span className="text-status-success font-bold">
                {t('profile.referral.earned', { months: referralInfo.total_reward_months })}
              </span>
            )}
          </div>
        )}
      </Card>

      {/* The partner programme, separate from the referral card above: that one
          rewards a friend's first lesson, this one pays a commission on a friend's
          first subscription. Two different ledgers, so two different entries. */}
      <Card className="p-4 mb-6 space-y-3">
        <div className="flex items-center gap-2">
          <Users className="w-5 h-5 text-primary" />
          <div className="text-sm font-bold font-arabic">{t('profile.partners.title')}</div>
        </div>
        <p className="text-micro text-text-muted leading-relaxed">
          {t('profile.partners.body')}
        </p>
        <Button variant="secondary" size="sm" className="w-full" onClick={() => navigate('/partners')}>
          {t('profile.partners.cta')}
        </Button>
      </Card>

      {/* Diagnostics Log (bug reporting aid) */}
      <Card className="p-4 mb-4 space-y-3">
        <button
          type="button"
          onClick={handleToggleDiagnostics}
          className="w-full flex items-center justify-between"
        >
          <label className="text-xs font-bold text-text-secondary flex items-center gap-2">
            <ScrollText className="w-4 h-4 text-primary" />
            {t('profile.diagnostics.label')}
          </label>
          <span className="text-micro font-arabic text-text-muted">
            {showDiagnostics ? t('profile.diagnostics.hide') : diagnosticsCount} ‹
          </span>
        </button>
        <p className="text-micro text-text-muted">
          {t('profile.diagnostics.body')}
        </p>

        {showDiagnostics && (
          <div className="space-y-2">
            <textarea
              readOnly
              dir="ltr"
              aria-label={t('profile.diagnostics.aria')}
              value={diagnosticsText}
              className="w-full h-40 bg-black border border-border-subtle rounded-xl p-2 text-micro font-mono text-text-secondary resize-none"
            />
            <div className="grid grid-cols-3 gap-2">
              <button
                onClick={handleCopyDiagnostics}
                className="py-2 rounded-xl text-micro font-bold border bg-surface-subtle border-border-subtle text-text-secondary pointer-hover:text-text-primary transition-colors flex items-center justify-center gap-1"
              >
                {diagnosticsCopied ? <Check className="w-3.5 h-3.5 text-status-success" /> : <Copy className="w-3.5 h-3.5" />}
                {diagnosticsCopied ? t('profile.diagnostics.copied') : t('profile.diagnostics.copy')}
              </button>
              <button
                onClick={handleDownloadDiagnostics}
                className="py-2 rounded-xl text-micro font-bold border bg-surface-subtle border-border-subtle text-text-secondary pointer-hover:text-text-primary transition-colors flex items-center justify-center gap-1"
              >
                <Download className="w-3.5 h-3.5" />
                {t('profile.diagnostics.download')}
              </button>
              <button
                onClick={() => {
                  clearDiagnostics();
                  setDiagnosticsText(formatDiagnosticsText());
                }}
                className="py-2 rounded-xl text-micro font-bold border bg-surface-subtle border-status-error/40 text-status-error pointer-hover:bg-status-error/10 transition-colors flex items-center justify-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {t('profile.diagnostics.clear')}
              </button>
            </div>
          </div>
        )}
      </Card>

      {/* Speech Speed Setting */}
      <Card className="p-4 mb-4 space-y-3">
        <div className="flex items-center justify-between">
          <label className="text-xs font-bold text-text-secondary flex items-center gap-2">
            <Volume2 className="w-4 h-4 text-primary" />
            {t('profile.tts.label')}
          </label>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            onClick={() => handleUpdateSpeed(1.0)}
            className={`py-2.5 rounded-xl text-xs font-semibold border transition-colors ${
              (user?.speechSpeed || 1.0) === 1.0
                ? 'bg-primary/20 border-primary text-primary shadow-glow-purple'
                : 'bg-surface-subtle border-border-subtle text-text-secondary'
            }`}
          >
            {t('profile.tts.normal')}
          </button>
          <button
            onClick={() => handleUpdateSpeed(0.8)}
            className={`py-2.5 rounded-xl text-xs font-semibold border transition-colors ${
              user?.speechSpeed === 0.8
                ? 'bg-primary/20 border-primary text-primary shadow-glow-purple'
                : 'bg-surface-subtle border-border-subtle text-text-secondary'
            }`}
          >
            {t('profile.tts.slow')}
          </button>
        </div>
      </Card>

      {/* Haptics Setting — feedback the learner feels. It carries no information
          the screen does not already show, so "off" costs nothing. */}
      <Card className="p-4 mb-4 space-y-3">
        <div className="flex items-center justify-between">
          <label className="text-xs font-bold text-text-secondary flex items-center gap-2">
            <Vibrate className="w-4 h-4 text-primary" />
            {t('profile.haptics.label')}
          </label>
        </div>
        <p className="text-micro text-text-muted">
          {t('profile.haptics.body')}
        </p>

        <div className="grid grid-cols-2 gap-2">
          <button
            onClick={() => handleUpdateHaptics(true)}
            aria-pressed={(user?.hapticsEnabled ?? true) === true}
            className={`py-2.5 rounded-xl text-xs font-semibold border transition-colors ${
              (user?.hapticsEnabled ?? true) === true
                ? 'bg-primary/20 border-primary text-primary shadow-glow-purple'
                : 'bg-surface-subtle border-border-subtle text-text-secondary'
            }`}
          >
            {t('profile.toggle.on')}
          </button>
          <button
            onClick={() => handleUpdateHaptics(false)}
            aria-pressed={user?.hapticsEnabled === false}
            className={`py-2.5 rounded-xl text-xs font-semibold border transition-colors ${
              user?.hapticsEnabled === false
                ? 'bg-primary/20 border-primary text-primary shadow-glow-purple'
                : 'bg-surface-subtle border-border-subtle text-text-secondary'
            }`}
          >
            {t('profile.toggle.off')}
          </button>
        </div>
      </Card>

      {/* Sarcasm Level Setting */}
      <Card className="p-4 mb-6 space-y-3">
        <label className="text-xs font-bold text-text-secondary flex items-center gap-2">
          <Sliders className="w-4 h-4 text-primary" />
          {t('profile.sarcasm.label')}
        </label>
        <p className="text-micro text-text-muted">
          {t('profile.sarcasm.body')}
        </p>

        <div className="grid grid-cols-3 gap-2">
          {[
            { label: t('profile.sarcasm.gentle'), value: 'GENTLE' },
            { label: t('profile.sarcasm.sassy'), value: 'SASSY' },
            { label: t('profile.sarcasm.deadpan'), value: 'DEADPAN' },
          ].map((item) => (
            <button
              key={item.value}
              onClick={() => handleUpdateSarcasm(item.value as SarcasmLevel)}
              className={`py-2.5 rounded-xl text-xs font-semibold border transition-colors ${
                (user?.sarcasmLevel || 'SASSY') === item.value
                  ? 'bg-primary/20 border-primary text-primary shadow-glow-purple'
                  : 'bg-surface-subtle border-border-subtle text-text-secondary'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </Card>

      {/* Level Setting — the placement result is an estimate, never a verdict. */}
      <Card className="p-4 mb-6 space-y-3">
        <label className="text-xs font-bold text-text-secondary flex items-center gap-2">
          <Sliders className="w-4 h-4 text-primary" />
          {t('profile.level.label')}
        </label>
        <p className="text-micro text-text-muted">
          {user?.placementEstimatedLevel
            ? t('profile.level.estimated', { level: user.placementEstimatedLevel })
            : t('profile.level.body')}
        </p>
        <div className="grid grid-cols-5 gap-2">
          {(['A0', 'A1', 'A2', 'B1', 'B2'] as CEFRLevel[]).map((level) => (
            <button
              key={level}
              onClick={() => handleUpdateLevel(level)}
              className={`py-2.5 rounded-xl text-xs font-german font-bold border transition-colors ${
                (user?.cefrLevel || 'A1') === level
                  ? 'bg-primary/20 border-primary text-primary shadow-glow-purple'
                  : 'bg-surface-subtle border-border-subtle text-text-secondary'
              }`}
            >
              {level}
            </button>
          ))}
        </div>
        {onOpenPlacement && (
          <button
            onClick={onOpenPlacement}
            className="w-full text-center text-xs font-arabic text-primary pointer-hover:underline transition-colors"
          >
            {t('profile.level.retake')}
          </button>
        )}
      </Card>

      {/* The learner's own copy of what Katzu remembers about them. */}
      <PersonalFactsCard />

      {/* Long memory (V21 Phase 3): transparent by design — view and delete. */}
      <Card className="p-4 mb-6 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <label className="text-xs font-bold text-text-secondary flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-primary" />
            {t('profile.memory.title')}
          </label>
          <button
            onClick={handleOpenMemory}
            className="text-micro font-arabic text-primary pointer-hover:underline transition-colors"
          >
            {memoryRows === null ? t('profile.memory.view') : t('profile.memory.refresh')}
          </button>
        </div>
        <p className="text-micro font-arabic text-text-muted leading-relaxed">
          {t('profile.memory.body')}
        </p>
        {memoryRows !== null && (
          memoryRows.length === 0 ? (
            <p className="text-micro font-arabic text-text-muted py-2">{t('profile.memory.empty')}</p>
          ) : (
            <div className="space-y-2">
              {memoryRows.map((row) => (
                <div key={row.patternId} className="flex items-center justify-between gap-2 rounded-xl bg-surface-subtle border border-border-subtle px-3 py-2">
                  <span className="min-w-0">
                    <span className="block text-micro font-arabic text-text-primary truncate">{row.labelAr}</span>
                    <span className="block text-micro font-arabic text-text-muted">
                      {t('profile.memory.rowMeta', {
                        kind:
                          row.kind === 'mistake'
                            ? t('profile.memory.mistake')
                            : t('profile.memory.weakWord'),
                        count: row.count,
                      })}
                    </span>
                  </span>
                  <button
                    onClick={() => handleDeleteMemoryPattern(row.patternId)}
                    className="shrink-0 rounded-full p-1.5 text-text-muted pointer-hover:text-status-error transition-colors"
                    aria-label={t('profile.memory.deleteRow')}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
              <button
                onClick={handleClearMemory}
                className="w-full text-center text-micro font-arabic text-status-error pointer-hover:underline transition-colors py-1"
              >
                {t('profile.memory.clear')}
              </button>
            </div>
          )
        )}
      </Card>

      {/* Profession focus (V21 Phase 3): steers scenario choice and the tutor's memory line. */}
      <Card className="p-4 mb-6 space-y-3">
        <label className="text-xs font-bold text-text-secondary flex items-center gap-2">
          <Users className="w-4 h-4 text-primary" />
          {t('profile.profession.label')}
        </label>
        <p className="text-micro font-arabic text-text-muted leading-relaxed">
          {t('profile.profession.body')}
        </p>
        <div className="grid grid-cols-3 gap-2">
          {(['medical', 'tech', 'other'] as const).map((option) => (
            <button
              key={option}
              onClick={() => handleUpdateProfession(option)}
              className={`py-2.5 rounded-xl text-xs font-arabic font-bold border transition-colors ${
                user?.profession === option
                  ? 'bg-primary/20 border-primary text-primary'
                  : 'bg-surface-subtle border-border-subtle text-text-secondary'
              }`}
            >
              {option === 'medical'
                ? t('profile.profession.medical')
                : option === 'tech'
                  ? t('profile.profession.tech')
                  : t('profile.profession.other')}
            </button>
          ))}
        </div>
      </Card>
      </CollapsibleSection>

      {/* Memory lives here too, but it is grouped with the data controls below
          rather than with preferences: it is about what Katzu remembers, not how
          the learner learns. */}
      <CollapsibleSection title={t('profile.section.privacy.title')} hint={t('profile.section.privacy.hint')}>
      {/* App Info & Sign Out */}
      <div className="space-y-3">
          <button
            type="button"
            role="switch"
            aria-checked={!analyticsOff}
            onClick={() => {
              const next = !analyticsOff;
              setAnalyticsOptOut(next);
              setAnalyticsOff(next);
            }}
            className="w-full flex items-center justify-between gap-3 py-3 px-3 rounded-2xl bg-surface-subtle border border-border-subtle min-h-[44px] pointer-hover:border-primary/40 transition-colors"
          >
            <span className="text-start">
              <span className="block text-xs font-bold font-arabic text-text-primary">{t('profile.analytics.title')}</span>
              <span className="block text-micro font-arabic text-text-muted mt-0.5 leading-relaxed">
                {t('profile.analytics.body')}
              </span>
            </span>
            <span className="shrink-0 flex flex-col items-center gap-1">
              <span className="text-[0.6rem] font-bold font-arabic text-text-secondary">
                {analyticsOff ? t('profile.switch.off') : t('profile.switch.on')}
              </span>
              <span
                className={`w-11 h-6 rounded-full flex items-center px-0.5 transition-colors ${
                  analyticsOff ? 'bg-surface-highest justify-start' : 'bg-primary justify-end'
                }`}
                aria-hidden
              >
                <span className="w-5 h-5 rounded-full bg-white shadow" />
              </span>
            </span>
          </button>

          {/* Daily reminder: off until this switch is on. The permission prompt
              is raised inside the tap, never on load, and the app promised the
              same words in onboarding. */}
          <button
            type="button"
            role="switch"
            aria-checked={pushOn === true}
            disabled={pushBusy || pushOn === null || !pushSupported()}
            onClick={handleToggleReminder}
            className="w-full flex items-center justify-between gap-3 py-3 px-3 rounded-2xl bg-surface-subtle border border-border-subtle min-h-[44px] pointer-hover:border-primary/40 transition-colors disabled:opacity-60"
          >
            <span className="text-start">
              <span className="block text-xs font-bold font-arabic text-text-primary">{t('profile.push.title')}</span>
              <span className="block text-micro font-arabic text-text-muted mt-0.5 leading-relaxed">
                {t('profile.push.body')}
              </span>
            </span>
            <span className="shrink-0 flex flex-col items-center gap-1">
              <span className="text-[0.6rem] font-bold font-arabic text-text-secondary">
                {pushOn ? t('profile.switch.on') : t('profile.switch.off')}
              </span>
              <span
                className={`w-11 h-6 rounded-full flex items-center px-0.5 transition-colors ${
                  pushOn ? 'bg-primary justify-end' : 'bg-surface-highest justify-start'
                }`}
                aria-hidden
              >
                <span className="w-5 h-5 rounded-full bg-white shadow" />
              </span>
            </span>
          </button>
          {pushError && (
            <p role="alert" className="text-micro font-arabic text-status-error leading-relaxed px-1">
              {pushError}
            </p>
          )}

          {/* Conversation review: the learner's half of the logging gate. The
              server stores nothing for this account until this is on, and
              turning it off deletes what was stored. */}
          <button
            type="button"
            role="switch"
            aria-checked={reviewConsent?.granted === true}
            disabled={!reviewConsent?.available || consentSaving}
            onClick={handleToggleReviewConsent}
            className="w-full flex items-center justify-between gap-3 py-3 px-3 rounded-2xl bg-surface-subtle border border-border-subtle min-h-[44px] pointer-hover:border-primary/40 transition-colors disabled:opacity-60"
          >
            <span className="text-start">
              <span className="block text-xs font-bold font-arabic text-text-primary">{t('profile.review.title')}</span>
              <span className="block text-micro font-arabic text-text-muted mt-0.5 leading-relaxed">
                {t('profile.review.body')}
              </span>
            </span>
            <span className="shrink-0 flex flex-col items-center gap-1">
              <span className="text-[0.6rem] font-bold font-arabic text-text-secondary">
                {reviewConsent?.granted ? t('profile.switch.on') : t('profile.switch.off')}
              </span>
              <span
                className={`w-11 h-6 rounded-full flex items-center px-0.5 transition-colors ${
                  reviewConsent?.granted ? 'bg-primary justify-end' : 'bg-surface-highest justify-start'
                }`}
                aria-hidden
              >
                <span className="w-5 h-5 rounded-full bg-white shadow" />
              </span>
            </span>
          </button>
          <p className="text-micro font-arabic text-text-muted leading-relaxed px-1">
            {t('profile.review.notice')}
          </p>
          {reviewConsent && !reviewConsent.available && (
            <p className="text-micro font-arabic text-text-muted leading-relaxed px-1">
              {t('profile.review.unavailable')}
            </p>
          )}
          {consentError && (
            <p role="alert" className="text-micro font-arabic text-status-error leading-relaxed px-1">
              {consentError}
            </p>
          )}

        <div className="flex items-center justify-center gap-4 text-xs text-text-secondary font-arabic">
          <button onClick={() => onOpenTrustPage?.('privacy')} className="pointer-hover:text-primary underline">{t('profile.privacy')}</button>
          <button onClick={() => onOpenTrustPage?.('terms')} className="pointer-hover:text-primary underline">{t('profile.terms')}</button>
          <button onClick={() => onOpenTrustPage?.('contact')} className="pointer-hover:text-primary underline">{t('profile.support')}</button>
        </div>
        <div className="p-4 rounded-2xl bg-surface-card border border-border-subtle text-center text-xs text-text-muted space-y-1">
          <div>Katzu Web App v1.0.0 (PWA)</div>
          <div className="text-text-secondary">{t('profile.credit')}</div>
        </div>
      </div>

      {/* Data Export (Phase 4) */}
      <Card className="p-4 mt-4 mb-4 space-y-2">
        <div className="flex items-center gap-2">
          <Download className="w-4 h-4 text-primary" />
          <span className="text-xs font-bold text-text-secondary">{t('profile.export.title')}</span>
        </div>
        <p className="text-micro text-text-muted leading-relaxed">
          {t('profile.export.body')}
        </p>
        <button
          onClick={handleExportData}
          disabled={exporting}
          className="w-full py-2.5 rounded-xl text-xs font-bold border transition-colors bg-surface-subtle border-border-subtle text-primary pointer-hover:bg-primary/10 disabled:opacity-50 flex items-center justify-center gap-2"
        >
          <Download className="w-4 h-4" />
          {exporting
            ? t('profile.export.preparing')
            : exportDone
              ? t('profile.export.done')
              : t('profile.export.cta')}
        </button>
      </Card>

      {/* Account Deletion (Phase 3): warning → explicit confirmation → delete */}
      <Card className="p-4 mb-4 border border-status-error/40 space-y-3">
        <div className="flex items-center gap-2">
          <Trash2 className="w-4 h-4 text-status-error" />
          <span className="text-xs font-bold text-status-error">{t('profile.delete.title')}</span>
        </div>
        <p className="text-micro text-text-muted leading-relaxed">
          {t('profile.delete.warning')}{' '}
          <b className="text-status-error">{t('profile.delete.irreversible')}</b>
          {t('profile.delete.bodyRest')}
        </p>
        {!showDeleteConfirm ? (
          <button
            onClick={() => { haptic('warning'); setShowDeleteConfirm(true); setDeleteConfirmText(''); setDeleteStatus('idle'); setDeleteError(''); }}
            className="w-full py-2.5 rounded-xl text-xs font-bold border transition-colors bg-status-error/10 border-status-error/40 text-status-error pointer-hover:bg-status-error/20"
          >
            {t('profile.delete.cta')}
          </button>
        ) : deleteStatus === 'success' ? (
          <div className="py-2.5 rounded-xl text-xs font-bold bg-status-success/15 border border-status-success/40 text-status-success text-center">
            {t('profile.delete.success')}
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-micro text-text-secondary">
              {t('profile.delete.confirmPrefix')}{' '}
              <b className="font-mono" dir="ltr">{deleteWord}</b>{' '}
              {t('profile.delete.confirmSuffix')}
            </p>
            <input
              type="text"
              aria-label={t('profile.delete.inputAria', { word: deleteWord })}
              value={deleteConfirmText}
              onChange={(e) => setDeleteConfirmText(e.target.value)}
              className="w-full h-11 bg-black border border-border-subtle focus:border-status-error rounded-xl px-4 text-sm font-arabic"
              placeholder={t('profile.delete.placeholder')}
            />
            {deleteStatus === 'error' && (
              <div className="p-2.5 rounded-xl bg-status-error/10 border border-status-error/40 text-micro text-status-error">
                {deleteError}
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={() => { setShowDeleteConfirm(false); setDeleteConfirmText(''); setDeleteStatus('idle'); }}
                disabled={deleteStatus === 'deleting'}
                className="py-2.5 rounded-xl text-xs font-bold border bg-surface-subtle border-border-subtle text-text-secondary disabled:opacity-50"
              >
                {t('profile.delete.cancel')}
              </button>
              <button
                onClick={handleDeleteAccount}
                disabled={deleteConfirmText.trim() !== deleteWord || deleteStatus === 'deleting'}
                className="py-2.5 rounded-xl text-xs font-bold bg-status-error text-on-danger disabled:opacity-40"
              >
                {deleteStatus === 'deleting'
                  ? t('profile.delete.deleting')
                  : t('profile.delete.confirm')}
              </button>
            </div>
          </div>
        )}
      </Card>
      </CollapsibleSection>

      {/* Signing out is an account action, not a data setting, and it must never
          need a fold to find: V33 hid it inside «بياناتك», which meant one extra
          tap on the only control a learner reaches for when they want to leave.
          Apple puts Sign Out at the foot of the account list, always visible;
          so does Katzu now. The smoke test that drives the deployed app is the
          thing that proves it is reachable without expanding anything. */}
      {/* HIDDEN DEBUG TOGGLE (off by default). Seven taps on the version line
          reveal it; nobody finds it by accident, and a learner never sees an
          «AI · model · ms» line they did not ask for. */}
      <button
        type="button"
        onClick={() => setVersionTaps((n) => n + 1)}
        className="mt-4 w-full py-1 text-center font-german text-micro text-kz-inkFaint/70"
        aria-label={t('profile.versionAria')}
      >
        Katzu 1.1.0
      </button>
      {versionTaps >= 7 && (
        <Card className="mt-2 p-4 mb-4 space-y-2" data-testid="debug-label-toggle">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold text-text-secondary">{t('profile.debug.label')}</span>
            <button
              type="button"
              role="switch"
              aria-checked={debugLabelOn}
              onClick={() => {
                const next = !debugLabelOn;
                setDebugLabelOn(next);
                setDebugLabelEnabled(next);
              }}
              className={`h-7 w-12 rounded-full border transition-colors ${
                debugLabelOn ? 'border-primary/60 bg-primary/30' : 'border-border-subtle bg-surface-subtle'
              }`}
            >
              <span
                className={`block h-5 w-5 rounded-full bg-primary transition-transform ${
                  debugLabelOn ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>
          <p className="text-micro text-text-muted leading-relaxed">
            {t('profile.debug.body')}
          </p>
        </Card>
      )}

      <Button
        variant="quiet"
        size="sm"
        className="mx-auto mt-6 mb-2 flex items-center justify-center gap-2"
        onClick={onSignOut}
      >
        <LogOut className="w-3.5 h-3.5" aria-hidden />
        {t('profile.signOut')}
      </Button>

      {/* Edit Name Modal */}
      <Modal isOpen={showEditName} onClose={() => setShowEditName(false)} title={t('profile.editNameTitle')}>
        <form onSubmit={handleSaveName} className="space-y-4 py-2">
          <input
            type="text"
            aria-label={t('profile.nameAria')}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            className="w-full h-12 bg-surface-card border border-border-subtle focus:border-primary rounded-xl px-4 text-sm font-arabic"
            placeholder={t('profile.namePlaceholder')}
            required
          />
          <Button type="submit" size="md" className="w-full">
            {t('profile.saveChanges')}
          </Button>
        </form>
      </Modal>
    </div>
  );
};
