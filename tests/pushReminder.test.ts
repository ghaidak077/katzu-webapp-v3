import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  b64urlToBytes,
  bytesToB64url,
  encryptPushPayload,
  pushEndpointAllowed,
  reminderDue,
  reminderHourUtc,
  reminderPayload,
  sendReminder,
  vapidHeaders,
} from '../cloudflare-push.js';

/**
 * The daily reminder is the first thing in this app that speaks at a learner
 * without being asked, so the tests here are about the two promises around it:
 * it can only reach a real push service, and it can only ring once a day — plus
 * the two standards it has to satisfy to arrive at all.
 *
 * The decrypter below is written from RFC 8291 rather than by calling the
 * sender's own helpers, so a wrong info string or a swapped HKDF salt fails the
 * round-trip instead of agreeing with itself.
 */

const root = fileURLToPath(new URL('..', import.meta.url));

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Receiver side of RFC 8291 / RFC 8188: decrypt one aes128gcm push body. */
async function decryptPush(
  body: Uint8Array,
  uaPrivate: CryptoKey,
  uaPublic: Uint8Array,
  authSecret: Uint8Array,
): Promise<string> {
  const salt = body.slice(0, 16);
  const idLength = body[20];
  const asPublic = body.slice(21, 21 + idLength);
  const cipher = body.slice(21 + idLength);

  const asKey = await crypto.subtle.importKey(
    'raw',
    asPublic,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, uaPrivate, 256),
  );
  const prk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: authSecret,
        info: concat(utf8('WebPush: info\u0000'), uaPublic, asPublic),
      },
      prk,
      256,
    ),
  );
  const ikmKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const contentKey = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: utf8('Content-Encoding: aes128gcm\u0000') },
    ikmKey,
    128,
  );
  const nonce = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: utf8('Content-Encoding: nonce\u0000') },
    ikmKey,
    96,
  );
  const aesKey = await crypto.subtle.importKey('raw', contentKey, 'AES-GCM', false, ['decrypt']);
  const record = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, aesKey, cipher),
  );
  // The last byte is the 0x02 record delimiter, not part of the payload.
  expect(record[record.length - 1]).toBe(2);
  return new TextDecoder().decode(record.slice(0, record.length - 1));
}

async function newBrowserKeys() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { privateKey: keys.privateKey, publicRaw, auth };
}

describe('a push endpoint must be a real push service', () => {
  it('accepts the four services a phone actually uses', () => {
    expect(pushEndpointAllowed('https://fcm.googleapis.com/fcm/send/abc123')).toBe(true);
    expect(pushEndpointAllowed('https://updates.push.services.mozilla.com/wpush/v2/xyz')).toBe(true);
    expect(pushEndpointAllowed('https://web.push.apple.com/QGVsbG8')).toBe(true);
    expect(pushEndpointAllowed('https://db5p.notify.windows.com/w/?token=x')).toBe(true);
  });

  it('refuses anything else, which is what stops this route being a fetch proxy', () => {
    expect(pushEndpointAllowed('http://fcm.googleapis.com/fcm/send/abc')).toBe(false);
    expect(pushEndpointAllowed('https://example.com/push')).toBe(false);
    // A suffix match has to be a real label boundary, not a substring.
    expect(pushEndpointAllowed('https://fcm.googleapis.com.evil.test/x')).toBe(false);
    expect(pushEndpointAllowed('https://user:pw@fcm.googleapis.com/x')).toBe(false);
    expect(pushEndpointAllowed('not a url')).toBe(false);
    expect(pushEndpointAllowed(`https://fcm.googleapis.com/${'a'.repeat(1300)}`)).toBe(false);
  });
});

describe('the hour is the learner\'s own', () => {
  it('converts a local hour to UTC with the offset JS reports', () => {
    // Cairo in winter is UTC+2, and getTimezoneOffset is minutes WEST of UTC.
    expect(reminderHourUtc(19, -120)).toBe(17);
    expect(reminderHourUtc(19, 180)).toBe(22);
    // A wrap past midnight stays inside 0–23 instead of going negative.
    expect(reminderHourUtc(1, -180)).toBe(22);
    expect(reminderHourUtc(19, 0)).toBe(19);
  });

  it('falls back to 17:00 UTC for a missing or impossible hour', () => {
    expect(reminderHourUtc(24, 0)).toBe(17);
    expect(reminderHourUtc(Number.NaN, 0)).toBe(17);
    expect(reminderHourUtc(19, 5000)).toBe(17);
  });
});

describe('when a reminder is due', () => {
  const record = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
    hour_utc: 17,
    last_sent_at: 0,
  };

  it('rings only in its own UTC hour', () => {
    expect(reminderDue(record, Date.UTC(2026, 0, 5, 17, 3))).toBe(true);
    expect(reminderDue(record, Date.UTC(2026, 0, 5, 18, 3))).toBe(false);
  });

  it('never rings twice inside a day, whatever the cron did', () => {
    // A retried cron inside the same hour must not double-ring.
    const sentThisHour = { ...record, last_sent_at: Date.UTC(2026, 0, 6, 17, 3) };
    expect(reminderDue(sentThisHour, Date.UTC(2026, 0, 6, 17, 40))).toBe(false);
    // The next day at the same hour is a new reminder, not a repeat.
    const sentYesterday = { ...record, last_sent_at: Date.UTC(2026, 0, 5, 17, 3) };
    expect(reminderDue(sentYesterday, Date.UTC(2026, 0, 6, 17, 5))).toBe(true);
  });

  it('drops a record whose endpoint was tampered with', () => {
    expect(reminderDue({ ...record, endpoint: 'https://evil.test/x' }, Date.UTC(2026, 0, 5, 17, 0))).toBe(false);
    expect(reminderDue({ ...record, hour_utc: undefined }, Date.UTC(2026, 0, 5, 17, 0))).toBe(false);
  });
});

describe('aes128gcm payloads', () => {
  it('round-trips Arabic text through an independent decrypter', async () => {
    const browser = await newBrowserKeys();
    const plaintext = reminderPayload('ar');
    const body = await encryptPushPayload(
      plaintext,
      bytesToB64url(browser.publicRaw),
      bytesToB64url(browser.auth),
    );
    expect(body.length).toBeGreaterThan(86);
    // RFC 8188 header: 16-byte salt, 4-byte record size, 1-byte key id length.
    expect(new DataView(body.buffer).getUint32(16)).toBe(4096);
    expect(body[20]).toBe(65);
    expect(body[21]).toBe(4);
    const out = await decryptPush(body, browser.privateKey, browser.publicRaw, browser.auth);
    expect(out).toBe(plaintext);
    expect(JSON.parse(out).url).toBe('/app/trail');
  });

  it('refuses keys that are not a P-256 point and a 16-byte secret', async () => {
    const browser = await newBrowserKeys();
    await expect(encryptPushPayload('{}', 'AAAA', bytesToB64url(browser.auth))).rejects.toThrow(
      'p256dh_invalid',
    );
    await expect(
      encryptPushPayload('{}', bytesToB64url(browser.publicRaw), bytesToB64url(new Uint8Array(8))),
    ).rejects.toThrow('auth_secret_invalid');
  });
});

describe('VAPID authorization', () => {
  async function keypair() {
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ]);
    const jwk = await crypto.subtle.exportKey('jwk', keys.privateKey);
    const x = b64urlToBytes(String(jwk.x));
    const y = b64urlToBytes(String(jwk.y));
    const publicRaw = concat(new Uint8Array([4]), x, y);
    return {
      verifyKey: keys.publicKey,
      env: {
        VAPID_PUBLIC_KEY: bytesToB64url(publicRaw),
        VAPID_PRIVATE_KEY: String(jwk.d),
      },
    };
  }

  it('signs a JWT the push service can verify with the shipped public key', async () => {
    const { env, verifyKey } = await keypair();
    const headers = await vapidHeaders('https://fcm.googleapis.com/fcm/send/abc', env, 1_767_000_000_000);
    const match = String(headers.Authorization).match(/^vapid t=([^,]+), k=(.+)$/);
    expect(match).not.toBeNull();
    const [encodedHeader, encodedClaims, encodedSignature] = String(match![1]).split('.');
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(encodedHeader)));
    const claims = JSON.parse(new TextDecoder().decode(b64urlToBytes(encodedClaims)));
    expect(header).toEqual({ typ: 'JWT', alg: 'ES256' });
    // aud is the push service ORIGIN, never the full endpoint.
    expect(claims.aud).toBe('https://fcm.googleapis.com');
    expect(claims.exp).toBe(Math.floor(1_767_000_000_000 / 1000) + 12 * 3600);
    expect(claims.sub).toMatch(/^mailto:/);
    expect(match![2]).toBe(env.VAPID_PUBLIC_KEY);

    const verified = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verifyKey,
      b64urlToBytes(encodedSignature),
      utf8(`${encodedHeader}.${encodedClaims}`),
    );
    expect(verified).toBe(true);
  });

  it('refuses to sign without the secret, instead of sending an unsigned push', async () => {
    await expect(vapidHeaders('https://fcm.googleapis.com/fcm/send/abc', {})).rejects.toThrow(
      'vapid_keys_missing',
    );
  });
});

describe('one reminder, bounded', () => {
  async function vapidEnv() {
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ]);
    const jwk = await crypto.subtle.exportKey('jwk', keys.privateKey);
    const publicRaw = concat(new Uint8Array([4]), b64urlToBytes(String(jwk.x)), b64urlToBytes(String(jwk.y)));
    return {
      VAPID_PUBLIC_KEY: bytesToB64url(publicRaw),
      VAPID_PRIVATE_KEY: String(jwk.d),
    };
  }

  it('gives the push service a deadline and reports a dead endpoint as gone', async () => {
    const browser = await newBrowserKeys();
    const env = await vapidEnv();
    let init: any = null;
    const outcome = await sendReminder(
      {
        endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
        lang: 'ar',
        keys: { p256dh: bytesToB64url(browser.publicRaw), auth: bytesToB64url(browser.auth) },
      },
      env,
      (async (_url: string, options: any) => {
        init = options;
        return new Response(null, { status: 410 });
      }) as never,
    );
    expect(outcome).toBe('gone');
    // Without this a stalled push service holds the cron pass open.
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('the shipped wiring', () => {
  it('has a service worker that shows and opens the reminder', () => {
    const source = readFileSync(join(root, 'public', 'push-sw.js'), 'utf8');
    expect(source).toContain("addEventListener('push'");
    expect(source).toContain("addEventListener('notificationclick'");
    expect(source).toContain('showNotification');
    expect(source).toContain("'/app/trail'");
  });

  it('appends that file to the generated worker', () => {
    const source = readFileSync(join(root, 'vite.config.ts'), 'utf8');
    expect(source).toContain("importScripts: ['push-sw.js']");
  });

  it('keeps the worker public key identical to the one the app subscribes with', () => {
    // A mismatch is the silent failure this whole feature has: the browser
    // subscribes with one key and every push is rejected by the push service.
    const wrangler = readFileSync(join(root, 'wrangler.toml'), 'utf8');
    const appEnv = readFileSync(join(root, '.env.production'), 'utf8');
    const workerKey = (wrangler.match(/^VAPID_PUBLIC_KEY\s*=\s*"([^"]*)"/m) || [])[1] || '';
    const appKey = (appEnv.match(/^VITE_VAPID_PUBLIC_KEY\s*=\s*"?([^"\r\n]*)"?/m) || [])[1] || '';
    if (!workerKey || workerKey === '__FILL_ME__' || !appKey) return;
    expect(appKey).toBe(workerKey);
  });

  it('schedules one reminder pass an hour and keeps the sweep on its own trigger', () => {
    const wrangler = readFileSync(join(root, 'wrangler.toml'), 'utf8');
    expect(wrangler).toContain('crons = ["47 4 * * *", "17 * * * *"]');
    const worker = readFileSync(join(root, 'cloudflare-unified-worker.js'), 'utf8');
    expect(worker).toContain('const SWEEP_CRON = "47 4 * * *"');
    expect(worker).toContain('sendDueReminders(env, Date.now())');
  });
});
