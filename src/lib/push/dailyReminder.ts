/**
 * The daily reminder, from the learner's side.
 *
 * THE PROMISE THIS KEEPS
 * Nothing is sent until the learner turns this on, and the permission prompt is
 * raised inside the tap that turns it on — never on load, never in onboarding.
 * With the switch off there is no subscription on the device and no record on the
 * server; turning it off removes both.
 *
 * WHY THE HOUR IS COMPUTED HERE
 * The server has no idea where the learner is. The device knows its own clock, so
 * it converts the one chosen hour (19:00 local) into a UTC hour once, at subscribe
 * time, and the cron simply compares that number with the current UTC hour. No
 * stored timezone, no DST table, no guessing.
 */

import { deletePushSubscription, savePushSubscription } from '@/lib/push/pushApi';

/** Local hour the reminder lands at. 19:00 is after work, before the evening. */
export const REMINDER_HOUR_LOCAL = 19;

/** The public half of the VAPID keypair. Public by design: every browser reads it. */
const VAPID_PUBLIC_KEY = String((import.meta as any).env?.VITE_VAPID_PUBLIC_KEY || '').trim();

export type ReminderFailure = 'unsupported' | 'denied' | 'server' | 'network' | 'unconfigured';

export type ReminderResult = { ok: true } | { ok: false; reason: ReminderFailure };

/** All three pieces a browser needs before a subscription is even possible. */
export function pushSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof window !== 'undefined' &&
    'PushManager' in window &&
    'Notification' in window
  );
}

/** base64url → the byte array `applicationServerKey` expects. */
export function urlBase64ToBytes(value: string): Uint8Array {
  const text = String(value || '');
  const padding = '='.repeat((4 - (text.length % 4)) % 4);
  const base64 = (text + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) out[index] = raw.charCodeAt(index);
  return out;
}

/** The UTC hour that is `localHour` on this device, as the worker stores it. */
export function reminderHourUtc(localHour = REMINDER_HOUR_LOCAL, offsetMinutes = new Date().getTimezoneOffset()): number {
  const utc = ((Math.trunc(localHour) + offsetMinutes / 60) % 24 + 24) % 24;
  return Math.round(utc) % 24;
}

async function activeRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!pushSupported()) return null;
  try {
    return await navigator.serviceWorker.ready;
  } catch {
    return null;
  }
}

/** The device's current subscription, or null when the reminder is off. */
export async function currentReminderSubscription(): Promise<PushSubscription | null> {
  const registration = await activeRegistration();
  if (!registration?.pushManager) return null;
  try {
    return await registration.pushManager.getSubscription();
  } catch {
    return null;
  }
}

/**
 * Turn the reminder on: ask, subscribe, then tell the server.
 *
 * The order matters. The prompt comes first (it can only be shown from a tap),
 * the subscription second, and the server last — if the server refuses, the local
 * subscription is removed again so the device never holds one the server does not
 * know about and the switch never claims a state that is not true.
 */
export async function enableDailyReminder(lang: string): Promise<ReminderResult> {
  if (!pushSupported()) return { ok: false, reason: 'unsupported' };
  if (!VAPID_PUBLIC_KEY) return { ok: false, reason: 'unconfigured' };

  let permission: NotificationPermission = Notification.permission;
  if (permission === 'default') {
    try {
      permission = await Notification.requestPermission();
    } catch {
      permission = 'denied';
    }
  }
  if (permission !== 'granted') return { ok: false, reason: 'denied' };

  const registration = await activeRegistration();
  if (!registration?.pushManager) return { ok: false, reason: 'unsupported' };

  let subscription: PushSubscription | null = await registration.pushManager.getSubscription().catch(() => null);
  try {
    subscription =
      subscription ||
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToBytes(VAPID_PUBLIC_KEY) as unknown as BufferSource,
      }));
  } catch {
    return { ok: false, reason: 'denied' };
  }

  const json = subscription.toJSON();
  const saved = await savePushSubscription({
    endpoint: json.endpoint || subscription.endpoint,
    keys: { p256dh: json.keys?.p256dh || '', auth: json.keys?.auth || '' },
    hour_utc: reminderHourUtc(),
    lang,
  });
  if (!saved.ok) {
    await subscription.unsubscribe().catch(() => false);
    return { ok: false, reason: saved.reason || 'server' };
  }
  return { ok: true };
}

/** Turn it off: remove the server record first, then the device subscription. */
export async function disableDailyReminder(): Promise<void> {
  const subscription = await currentReminderSubscription();
  if (!subscription) return;
  await deletePushSubscription(subscription.endpoint);
  await subscription.unsubscribe().catch(() => false);
}
