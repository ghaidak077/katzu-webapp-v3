/**
 * The manual Sham Cash route: one wallet, one honest promise, no automation yet.
 *
 * WHAT THE LEARNER DOES
 * Scans the owner's wallet QR (or copies the address), sends the plan amount from
 * the Sham Cash app, then sends a screenshot of the transfer to the support
 * address. A person matches the transfer to an account and sends back an
 * activation code, which the existing `/verify` path redeems — unchanged.
 *
 * WHY NOTHING HERE SAYS "INSTANT"
 * Nobody is watching the wallet from code, so the subscription cannot start at
 * the moment of payment. `manual: true` from the server is rendered as that
 * sentence. When an automatic check arrives, it is added beside this path and the
 * sentence is removed from the server, not weakened here.
 *
 * WHERE THE FACTS COME FROM
 * The wallet address, the holder's name, the QR path and the support address all
 * arrive from `GET /pricing` (which reads `pricing.config.json`). Nothing about
 * money is typed into a component.
 */

import { SITE_URL } from '@/lib/utils/links';
import type { ShamCashInfo } from '@/lib/offers/priceSource';

export type { ShamCashInfo };

/**
 * The QR image. Served by the site property, so the app and the site show the
 * same generated code; a path that is already absolute is left alone.
 */
export function shamCashQrUrl(pay: Pick<ShamCashInfo, 'qrPath'>): string {
  const path = String(pay?.qrPath || '').trim();
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  return `${SITE_URL}${path.startsWith('/') ? '' : '/'}${path}`;
}

/**
 * The proof email, pre-filled with the plan and the amount so the owner does not
 * have to guess which purchase a screenshot belongs to.
 */
export function shamCashProofMailto(args: {
  email: string;
  planName: string;
  amount: string | null;
}): string {
  const email = String(args.email || '').trim();
  const amount = args.amount ? ` بسعر ${args.amount}` : '';
  const subject = `إثبات دفع — كاتزو — ${args.planName}`;
  const body = [
    'مرحباً،',
    '',
    `حوّلت مبلغ باقة ${args.planName}${amount} عبر شام كاش.`,
    'أرفقت صورة التحويل.',
    '',
    'بريدي في Google (حساب كاتزو):',
    'اسم المُحوِّل على شام كاش:',
    'تاريخ ووقت التحويل:',
  ].join('\n');
  return `mailto:${email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}
