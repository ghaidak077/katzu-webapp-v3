/**
 * The manual Sham Cash claim, filed from inside the app.
 *
 * WHY THIS IS NOT IN `workerClient.ts`
 * A single file that already carries every route would grow without limit; these
 * two calls belong to one payment route, not to the app's API surface. They still
 * use the client's one credential rule — a session token in the Authorization
 * header only — and they still return `code`, never a sentence, so the card owns
 * every word the learner reads.
 *
 * The transfer happens in the Sham Cash app, which this code cannot see. The
 * learner reports the transfer number, the server files it against the signed-in
 * account, and a person checks it before a code is minted.
 */

import { WORKER_BASE_URL } from '@/lib/api/workerUrl';
import { workerClient } from '@/lib/api/workerClient';

const baseUrl = WORKER_BASE_URL.replace(/\/+$/, '');

export interface PaymentClaimResult {
  success: boolean;
  id?: string;
  status?: string;
  /** Why it failed: UNAUTHENTICATED, INVALID_TRANSACTION, NETWORK, … */
  code?: string;
}

export async function submitPaymentClaim(args: {
  plan: string;
  transactionId: string;
  payerName?: string;
}): Promise<PaymentClaimResult> {
  if (!baseUrl) return { success: false, code: 'NETWORK' };
  const token = await workerClient.getEffectiveAuthToken();
  if (!token) return { success: false, code: 'UNAUTHENTICATED' };
  try {
    const res = await fetch(`${baseUrl}/payment/claim`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify({
        plan: args.plan,
        transactionId: args.transactionId,
        payerName: args.payerName || '',
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      return { success: false, code: String(data?.code || data?.error || 'CLAIM_FAILED') };
    }
    return { success: true, id: data.id, status: data.status };
  } catch {
    return { success: false, code: 'NETWORK' };
  }
}

/**
 * What this account already claimed. `null` means the server could not answer,
 * which is different from an empty list and is never rendered as "no claim".
 */
export async function getPaymentClaims(): Promise<
  Array<{ id: string; plan: string; months: number; status: string; createdAt: number }> | null
> {
  if (!baseUrl) return null;
  const token = await workerClient.getEffectiveAuthToken();
  if (!token) return null;
  try {
    const res = await fetch(`${baseUrl}/payment/claims`, {
      headers: { Authorization: 'Bearer ' + token },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data?.claims) ? data.claims : null;
  } catch {
    return null;
  }
}
