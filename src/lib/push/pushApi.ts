/**
 * The two calls that keep the reminder record on the server in step with the
 * device: store this device's subscription, or delete it.
 *
 * They live in their own file rather than on `WorkerClient` because the client is
 * at its size budget, and they reuse the client's one transport (`authedFetch`)
 * instead of opening a second way to send a session token — a Bearer header, never
 * a body field.
 *
 * Both return a result instead of throwing: the caller has already changed
 * something on the device (a subscription exists, or it was removed) and has to
 * undo or accept that either way.
 */

import { workerClient } from '@/lib/api/workerClient';

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  /** The learner's own 19:00, converted to UTC on the device. */
  hour_utc: number;
  /** UI language at subscribe time, so the reminder speaks the app's language. */
  lang: string;
}

/** Stores one device's subscription so the hourly cron can reach it. */
export async function savePushSubscription(
  input: PushSubscriptionInput,
): Promise<{ ok: boolean; reason?: 'server' | 'network' }> {
  try {
    const response = await workerClient.authedFetch('/push/subscribe', { ...input });
    return response.ok ? { ok: true } : { ok: false, reason: 'server' };
  } catch {
    return { ok: false, reason: 'network' };
  }
}

/** Deletes this device's server record. Best-effort: the device unsubscribes anyway. */
export async function deletePushSubscription(endpoint: string): Promise<boolean> {
  try {
    const response = await workerClient.authedFetch('/push/unsubscribe', { endpoint });
    return response.ok;
  } catch {
    return false;
  }
}
