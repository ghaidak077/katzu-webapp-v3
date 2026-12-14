import React, { useCallback, useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { GlassCard } from '@/components/glass/GlassCard';
import { Button } from '@/components/ui/Button';
import { haptic } from '@/lib/utils/haptics';
import { useLanguage } from '@/lib/i18n/LanguageProvider';
import { getPaymentClaims, submitPaymentClaim } from '@/lib/api/paymentClaims';
import type { UiStringKey } from '@/lib/i18n/strings';
import {
  shamCashQrUrl,
  type ShamCashInfo,
} from '@/lib/offers/shamCash';

export interface ShamCashCardProps {
  pay: ShamCashInfo;
  /** The plan the learner tapped, as the price table names it. */
  planId: string;
  planName: string;
  /** That plan's price as the server sent it, or `null` when it sent none. */
  amount: string | null;
  onHaveCode: () => void;
  onLater: () => void;
}

/**
 * Paying by Sham Cash, entirely inside the app.
 *
 * The transfer itself happens in the Sham Cash app — nothing here can watch a
 * wallet — so the learner comes back with the one thing the wallet gives every
 * payer: the transfer number (رقم العملية). The card files that number against
 * the signed-in account through `POST /payment/claim`, and a person then checks
 * it and sends a code. The learner never leaves the app to prove they paid, and
 * the card keeps saying "pending" after a reload instead of asking for a second
 * transfer.
 *
 * It never claims the plan starts at payment time: the transfer is checked by a
 * person, and `manual` on the server turns into that sentence.
 */
export const ShamCashCard: React.FC<ShamCashCardProps> = ({
  pay,
  planId,
  planName,
  amount,
  onHaveCode,
  onLater,
}) => {
  const { t } = useLanguage();
  const [copied, setCopied] = useState(false);
  const [transactionId, setTransactionId] = useState('');
  const [payerName, setPayerName] = useState('');
  const [sending, setSending] = useState(false);
  const [errorKey, setErrorKey] = useState<UiStringKey | ''>('');
  /** A claim already on file for this account, so the form is not shown twice. */
  const [pendingClaim, setPendingClaim] = useState(false);
  const [justSent, setJustSent] = useState(false);

  useEffect(() => {
    let alive = true;
    void getPaymentClaims().then((rows) => {
      if (!alive || !rows) return;
      setPendingClaim(rows.some((row) => row.status === 'pending'));
    });
    return () => {
      alive = false;
    };
  }, []);

  const copyAddress = useCallback(async () => {
    haptic('select');
    try {
      await navigator.clipboard.writeText(pay.walletId);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* No clipboard: the address is on screen and can be selected by hand. */
    }
  }, [pay.walletId]);

  const submitClaim = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      const reference = transactionId.trim();
      if (!reference || sending) return;
      haptic('select');
      setSending(true);
      setErrorKey('');
      const result = await submitPaymentClaim({
        plan: planId,
        transactionId: reference,
        payerName: payerName.trim(),
      });
      setSending(false);
      if (result.success) {
        setPendingClaim(true);
        setJustSent(true);
        return;
      }
      setErrorKey(
        result.code === 'UNAUTHENTICATED'
          ? 'paywall.shamClaimSignIn'
          : result.code === 'INVALID_TRANSACTION'
            ? 'paywall.shamTxnBad'
            : 'paywall.shamClaimFailed',
      );
    },
    [payerName, planId, sending, transactionId],
  );

  const qr = shamCashQrUrl(pay);
  const showForm = !pendingClaim;

  return (
    <GlassCard>
      <p className="kz-ar-caption font-bold text-kz-ink">{t('paywall.shamHeading')}</p>
      <p className="kz-ar-micro mt-1 text-kz-inkDim">{t('paywall.shamIntro')}</p>

      <div className="mt-3 flex items-start gap-3">
        {qr ? (
          <img
            src={qr}
            alt={t('paywall.shamQrAlt')}
            width={132}
            height={174}
            loading="lazy"
            decoding="async"
            className="shrink-0 rounded-xl bg-white"
            // A QR only scans at a real pixel size; the size is not a design token.
            style={{ width: 132, height: 174 }}
          />
        ) : null}
        <div className="min-w-0">
          {amount ? (
            <p className="kz-ar-caption font-bold text-primary">
              {/* The amount is its own direction: inside an Arabic sentence "$49.99"
                  otherwise renders as "49.99$" and reads like a different number. */}
              {t('paywall.shamAmount', { amount: '' }).trim()}{' '}
              <span dir="ltr" className="inline-block">
                {amount}
              </span>
            </p>
          ) : null}
          <p className="kz-ar-micro mt-2 text-kz-inkFaint">{t('paywall.shamAddress')}</p>
          <p dir="ltr" className="select-all break-all font-mono text-micro text-kz-ink">
            {pay.walletId}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={copyAddress}
            className="mt-2"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-status-success" aria-hidden />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden />
            )}
            <span>{copied ? t('paywall.shamCopied') : t('paywall.shamCopy')}</span>
          </Button>
        </div>
      </div>

      <ol className="mt-3 space-y-1">
        {[
          t('paywall.shamStep1'),
          t('paywall.shamStep2'),
          t('paywall.shamStep3'),
          t('paywall.shamStep4', { hours: pay.activationHours }),
        ].map((step, i) => (
          <li key={i} className="kz-ar-micro text-kz-inkDim">
            {`${i + 1}. ${step}`}
          </li>
        ))}
      </ol>

      <p className="kz-ar-micro mt-2 text-kz-inkFaint">{t('paywall.shamSafety')}</p>
      {pay.manual ? (
        <p className="kz-ar-micro mt-1 text-kz-inkFaint">{t('paywall.shamManual')}</p>
      ) : null}

      <div className="mt-4 border-t border-white/10 pt-3">
        <p className="kz-ar-caption font-bold text-kz-ink">{t('paywall.shamClaimTitle')}</p>

        {pendingClaim ? (
          <p
            role="status"
            aria-live="polite"
            className="mt-2 flex items-start gap-1.5 rounded-lg border border-status-success/30 bg-status-success/15 p-2 text-micro font-arabic text-status-success"
          >
            <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>
              {justSent
                ? t('paywall.shamClaimOk', { hours: pay.activationHours })
                : t('paywall.shamClaimPending', { plan: planName })}
            </span>
          </p>
        ) : (
          <form onSubmit={submitClaim} className="mt-2 space-y-2">
            <label className="block">
              <span className="kz-ar-micro text-kz-inkDim">{t('paywall.shamTxnLabel')}</span>
              <input
                type="text"
                dir="ltr"
                inputMode="numeric"
                autoComplete="off"
                value={transactionId}
                onChange={(event) => setTransactionId(event.target.value)}
                className="mt-1 min-h-touch w-full rounded-xl border border-white/10 bg-black px-3 font-mono text-xs tracking-wider text-kz-ink"
              />
            </label>
            <label className="block">
              <span className="kz-ar-micro text-kz-inkDim">{t('paywall.shamPayerLabel')}</span>
              <input
                type="text"
                autoComplete="off"
                value={payerName}
                onChange={(event) => setPayerName(event.target.value)}
                className="mt-1 min-h-touch w-full rounded-xl border border-white/10 bg-black px-3 font-arabic text-xs text-kz-ink"
              />
            </label>
            {errorKey ? (
              <p
                role="alert"
                className="rounded-lg border border-status-error/30 bg-status-error/15 p-2 text-micro font-arabic text-status-error"
              >
                {t(errorKey)}
              </p>
            ) : null}
            <Button
              type="submit"
              variant="primary"
              fullWidth
              isLoading={sending}
              disabled={sending || !transactionId.trim()}
            >
              {sending ? t('paywall.shamSending') : t('paywall.shamSend')}
            </Button>
          </form>
        )}
      </div>

      <div className="mt-3 flex flex-col gap-2">
        <Button variant="secondary" fullWidth onClick={onHaveCode}>
          <span>{t('paywall.haveCode')}</span>
        </Button>
        <Button variant="quiet" fullWidth onClick={onLater}>
          <span>{t('paywall.later')}</span>
        </Button>
      </div>
    </GlassCard>
  );
};

export default ShamCashCard;
