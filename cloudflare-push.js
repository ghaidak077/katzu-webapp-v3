/**
 * Web push — the daily reminder, and only for a learner who asked for it.
 *
 * WHY IT EXISTS
 * The app promised for a year that it would never send a notification, and the
 * promise was kept by handing out an `.ics` file. That is still the default:
 * nothing is sent until the learner turns the switch on in Settings, the browser
 * asks for permission at that moment (never on load), and off means off. The
 * onboarding promise was rewritten in the same change, so the app cannot now
 * claim one thing and do another.
 *
 * WHAT THE SERVER OWNS
 *  - the subscription record (endpoint + the two browser keys), in USER_PROGRESS
 *    KV under `push:sub:<sub>:<hash>` with a per-account index at
 *    `push:idx:<sub>` — the same shape `sessions_by_sub` uses, because KV has no
 *    prefix listing per user;
 *  - the hour to send, stored as a UTC hour computed on the learner's own clock
 *    at subscribe time (`hour_utc`), so the server never has to guess a timezone;
 *  - a 20-hour guard, so a retried cron can never ring twice in one day;
 *  - pruning: a push service answering 404/410 means the subscription is dead
 *    and the record is deleted, which is the only honest way to keep the list
 *    from filling with devices that no longer exist.
 *
 * CRYPTO
 * Two standards, both implemented here with WebCrypto only (no dependency):
 *  - RFC 8292 VAPID: an ES256 JWT naming the push service origin, sent in the
 *    `Authorization: vapid t=…, k=…` header. The public key is a plain var
 *    (`VAPID_PUBLIC_KEY`) because every browser needs it to subscribe; the
 *    private key is a secret (`VAPID_PRIVATE_KEY`) the owner sets.
 *  - RFC 8291 `aes128gcm`: ECDH P-256 against the browser's `p256dh`, HKDF twice
 *    (once for the shared secret, once for the content key and nonce), AES-GCM
 *    over `payload || 0x02` and the RFC 8188 header in front.
 *
 * HONEST LIMIT
 * Unit tests prove the JWT verifies with its own public key and that a payload
 * decrypts back to the exact JSON with an independent decrypter. Only a real
 * phone can prove a push service accepts the delivery, and that has not been
 * done from this repository.
 */

const PUSH_SUB_PREFIX = "push:sub:";
const PUSH_IDX_PREFIX = "push:idx:";

/**
 * The push services we are willing to POST to.
 *
 * The endpoint is learner input and the worker then fetches it, so an open
 * allowlist would turn this route into a request forwarder (SSRF) pointed at any
 * host on the internet. Every real push service is in this list: Chrome/Edge/
 * Brave use FCM, Firefox uses Mozilla autopush, Safari uses Apple.
 */
const PUSH_HOST_SUFFIXES = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "push.services.mozilla.com",
  "push.apple.com",
  "notify.windows.com",
];

/** A day, so a phone that was offline still shows the reminder when it wakes. */
const PUSH_TTL_SECONDS = 86400;

/** Nobody is reminded twice inside one day, whatever the cron did. */
const MIN_HOURS_BETWEEN_SENDS = 20;

/** Stop reminding someone who already practised in this window. */
const ACTIVE_TODAY_HOURS = 12;

const REMINDER_COPY = {
  ar: {
    title: "كَاتْزُو",
    body: "بقيت عشر دقائق اليوم. محادثة واحدة وتكفي — أفتحك؟",
  },
  en: {
    title: "Katzu",
    body: "Ten minutes left today. One conversation is enough — shall we?",
  },
  id: {
    title: "Katzu",
    body: "Sisa sepuluh menit hari ini. Satu percakapan sudah cukup — mulai?",
  },
};

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** base64url → bytes. Padding is optional and both alphabets are refused. */
export function b64urlToBytes(value) {
  const text = String(value || "").trim().replace(/=+$/, "");
  if (!text || /[^A-Za-z0-9\-_]/.test(text)) throw new Error("invalid_base64url");
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (const char of text) {
    buffer = (buffer << 6) | B64URL.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

/** bytes → unpadded base64url. */
export function bytesToB64url(bytes) {
  const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of source) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      out += B64URL[(buffer >> bits) & 0x3f];
    }
  }
  if (bits > 0) out += B64URL[(buffer << (6 - bits)) & 0x3f];
  return out;
}

function utf8(value) {
  return new TextEncoder().encode(String(value));
}

function concat(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function sha256Hex(value) {
  return crypto.subtle.digest("SHA-256", utf8(value)).then((digest) =>
    [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
  );
}

/**
 * Is this a push endpoint we may call?
 *
 * HTTPS only, bounded length, and the host must end in a known push-service
 * suffix. Called on subscribe AND again before every send: a record written
 * before a rule changed must not become a live request later.
 */
export function pushEndpointAllowed(endpoint) {
  if (typeof endpoint !== "string") return false;
  const text = endpoint.trim();
  if (!text || text.length > 1200) return false;
  let url;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}

/**
 * The UTC hour to send at, from the learner's local hour and their clock offset.
 *
 * `Date#getTimezoneOffset` is minutes WEST of UTC (Cairo in winter is -120), so
 * the conversion is `local + offset/60`. Kept as a separate function because it
 * is the one piece of timezone arithmetic a test can pin without a browser.
 */
export function reminderHourUtc(localHour, offsetMinutes) {
  const hour = Number(localHour);
  const offset = Number(offsetMinutes);
  if (!Number.isFinite(hour) || hour < 0 || hour > 23) return 17;
  if (!Number.isFinite(offset) || offset < -840 || offset > 840) return 17;
  const utc = ((Math.floor(hour) + offset / 60) % 24 + 24) % 24;
  return Math.round(utc) % 24;
}

/** Should this record be sent at `nowMs`? Pure, so the cron rule is testable. */
export function reminderDue(record, nowMs) {
  if (!record || !record.endpoint || !pushEndpointAllowed(record.endpoint)) return false;
  const hour = Number(record.hour_utc);
  if (!Number.isFinite(hour)) return false;
  const now = Number(nowMs);
  if (!Number.isFinite(now)) return false;
  if (new Date(now).getUTCHours() !== Math.trunc(hour)) return false;
  const last = Number(record.last_sent_at) || 0;
  return now - last >= MIN_HOURS_BETWEEN_SENDS * 3600 * 1000;
}

/**
 * The `Authorization` header for one push service (RFC 8292).
 *
 * `k` is the same public key the browser subscribed with, so a rotation has to
 * reach both places at once — which is why the keypair is generated once and
 * both halves are stored together, never re-derived.
 */
export async function vapidHeaders(endpoint, env, nowMs = Date.now()) {
  const publicKey = String(env?.VAPID_PUBLIC_KEY || "").trim();
  const privateKey = String(env?.VAPID_PRIVATE_KEY || "").trim();
  const subject = String(env?.VAPID_SUBJECT || "").trim() || "mailto:owner@katzuai.com";
  if (!publicKey || !privateKey) throw new Error("vapid_keys_missing");

  const rawPublic = b64urlToBytes(publicKey);
  if (rawPublic.length !== 65 || rawPublic[0] !== 4) throw new Error("vapid_public_key_invalid");
  const rawPrivate = b64urlToBytes(privateKey);
  if (rawPrivate.length !== 32) throw new Error("vapid_private_key_invalid");

  const key = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      d: bytesToB64url(rawPrivate),
      x: bytesToB64url(rawPublic.slice(1, 33)),
      y: bytesToB64url(rawPublic.slice(33, 65)),
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );

  const header = bytesToB64url(utf8(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = bytesToB64url(
    utf8(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor(Number(nowMs) / 1000) + 12 * 3600,
        sub: subject,
      }),
    ),
  );
  const unsigned = `${header}.${claims}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    utf8(unsigned),
  );

  return {
    Authorization: `vapid t=${unsigned}.${bytesToB64url(new Uint8Array(signature))}, k=${publicKey}`,
    TTL: String(PUSH_TTL_SECONDS),
  };
}

/**
 * Encrypt one payload for one subscription (RFC 8291 / RFC 8188, single record).
 *
 * Returns the whole request body: 16-byte salt, 4-byte record size, 1-byte key
 * id length, the 65-byte app-server public key, then the ciphertext.
 */
export async function encryptPushPayload(plaintext, p256dh, authSecret) {
  const uaPublic = b64urlToBytes(p256dh);
  const auth = b64urlToBytes(authSecret);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("p256dh_invalid");
  if (auth.length !== 16) throw new Error("auth_secret_invalid");

  const asKeys = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey(
    "raw",
    uaPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asKeys.privateKey, 256),
  );

  // PRK = HKDF-Extract(auth_secret, ecdh_secret); no expand here.
  const prk = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: auth,
        info: concat(utf8("WebPush: info\u0000"), uaPublic, asPublic),
      },
      prk,
      256,
    ),
  );

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const ikmKey = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const contentKey = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info: utf8("Content-Encoding: aes128gcm\u0000") },
    ikmKey,
    128,
  );
  const nonce = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info: utf8("Content-Encoding: nonce\u0000") },
    ikmKey,
    96,
  );

  const aesKey = await crypto.subtle.importKey("raw", contentKey, "AES-GCM", false, ["encrypt"]);
  // 0x02 is the last-record delimiter: without it a push service treats the
  // message as one record of a longer stream and holds it back.
  const record = concat(utf8(plaintext), new Uint8Array([2]));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, record),
  );

  const header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = 65;
  header.set(asPublic, 21);

  return concat(header, cipher);
}

/** One notification's payload, in the learner's UI language. */
export function reminderPayload(lang) {
  const copy = REMINDER_COPY[String(lang || "ar").slice(0, 2)] || REMINDER_COPY.ar;
  return JSON.stringify({
    title: copy.title,
    body: copy.body,
    url: "/app/trail",
    tag: "katzu-daily",
    lang: String(lang || "ar").slice(0, 2),
  });
}

/**
 * Send one stored reminder. Returns `"sent" | "gone" | "error"`.
 *
 * `gone` is the only branch that changes storage: 404/410 means the push service
 * itself says this endpoint no longer exists.
 */
export async function sendReminder(record, env, fetchImpl = fetch) {
  const payload = reminderPayload(record.lang);
  const body = await encryptPushPayload(payload, record.keys?.p256dh, record.keys?.auth);
  const vapid = await vapidHeaders(record.endpoint, env);
  const response = await fetchImpl(record.endpoint, {
    method: "POST",
    headers: {
      ...vapid,
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      Urgency: "normal",
    },
    body,
    // A push service that does not answer must cost one reminder, not the whole
    // cron pass: the next hour tries again.
    signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(10000) : undefined,
  });
  if (response.status === 404 || response.status === 410) return "gone";
  if (response.ok) return "sent";
  return `error:${response.status}`;
}

/** The index of one account's subscription hashes (bounded, newest first). */
async function readIndex(sub, env) {
  try {
    const raw = await env.USER_PROGRESS.get(`${PUSH_IDX_PREFIX}${sub}`);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

async function writeIndex(sub, hashes, env) {
  await env.USER_PROGRESS.put(`${PUSH_IDX_PREFIX}${sub}`, JSON.stringify(hashes.slice(0, 10)));
}

/** Delete one subscription and its index entry. Idempotent by design. */
async function removeSubscription(sub, hash, env) {
  await env.USER_PROGRESS.delete(`${PUSH_SUB_PREFIX}${sub}:${hash}`);
  const next = (await readIndex(sub, env)).filter((entry) => entry !== hash);
  await writeIndex(sub, next, env);
}

/**
 * POST /push/subscribe · /push/unsubscribe · /push/status
 *
 * A session token is required for all three: a subscription belongs to an
 * account, and an anonymous `endpoint` POST would let anyone write rows that the
 * cron later fetches. Returns null for a path this module does not own.
 */
export async function handlePushRoutes(url, request, env, cors, deps = {}) {
  const path = url?.pathname;
  if (
    path !== "/push/subscribe" &&
    path !== "/push/unsubscribe" &&
    path !== "/push/status"
  ) {
    return null;
  }
  if (request.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405, cors);
  }
  if (!env?.USER_PROGRESS) {
    return json({ error: "push_storage_unavailable" }, 503, cors);
  }

  const body = await request.json().catch(() => null);
  const bearer = request.headers.get("Authorization") || "";
  const token = bearer.startsWith("Bearer ") ? bearer.slice(7).trim() : null;
  const account = token && typeof deps.authenticate === "function"
    ? await deps.authenticate(token)
    : null;
  if (!account?.sub) {
    return json({ error: "unauthenticated", code: "UNAUTHENTICATED" }, 401, cors);
  }
  const sub = String(account.sub);

  if (path === "/push/status") {
    const hashes = await readIndex(sub, env);
    let hour = null;
    for (const hash of hashes) {
      const raw = await env.USER_PROGRESS.get(`${PUSH_SUB_PREFIX}${sub}:${hash}`, {
        type: "json",
      }).catch(() => null);
      if (raw?.endpoint) {
        hour = Number(raw.hour_utc);
        break;
      }
    }
    return json({ enabled: hour !== null, hour_utc: hour, devices: hashes.length }, 200, cors);
  }

  if (path === "/push/unsubscribe") {
    if (body?.all === true) {
      const hashes = await readIndex(sub, env);
      for (const hash of hashes) {
        await env.USER_PROGRESS.delete(`${PUSH_SUB_PREFIX}${sub}:${hash}`);
      }
      await writeIndex(sub, [], env);
      return json({ success: true, removed: hashes.length }, 200, cors);
    }
    const endpoint = String(body?.endpoint || "").trim();
    if (!pushEndpointAllowed(endpoint)) {
      return json({ error: "invalid_endpoint" }, 400, cors);
    }
    await removeSubscription(sub, await sha256Hex(endpoint), env);
    return json({ success: true }, 200, cors);
  }

  // /push/subscribe
  const endpoint = String(body?.endpoint || "").trim();
  const p256dh = String(body?.keys?.p256dh || "").trim();
  const auth = String(body?.keys?.auth || "").trim();
  if (!pushEndpointAllowed(endpoint)) {
    return json(
      {
        error: "invalid_endpoint",
        message: "هذا الجهاز لم يعطِ عنوان إشعار يقبله الخادم.",
      },
      400,
      cors,
    );
  }
  try {
    b64urlToBytes(p256dh);
    b64urlToBytes(auth);
  } catch {
    return json({ error: "invalid_keys" }, 400, cors);
  }

  const hour = Number.isInteger(body?.hour_utc) && body.hour_utc >= 0 && body.hour_utc <= 23
    ? body.hour_utc
    : 17;
  const lang = ["ar", "en", "id"].includes(String(body?.lang)) ? String(body.lang) : "ar";
  const hash = await sha256Hex(endpoint);
  const key = `${PUSH_SUB_PREFIX}${sub}:${hash}`;

  const record = {
    sub,
    endpoint,
    keys: { p256dh, auth },
    hour_utc: hour,
    lang,
    created_at: Date.now(),
    last_sent_at: 0,
  };
  await env.USER_PROGRESS.put(key, JSON.stringify(record));

  const hashes = (await readIndex(sub, env)).filter((entry) => entry !== hash);
  hashes.unshift(hash);
  await writeIndex(sub, hashes, env);

  return json({ success: true, hour_utc: hour }, 200, cors);
}

/**
 * The cron entry: send every reminder that is due at this hour.
 *
 * Bounded on purpose — one KV list page per run (1000 keys), because a cron has
 * a CPU budget and a learner list that outgrows this needs a D1 table, not a
 * longer loop. Returns counters so the log line is evidence, not a claim.
 */
export async function sendDueReminders(env, nowMs = Date.now(), fetchImpl = fetch) {
  const result = { scanned: 0, due: 0, sent: 0, pruned: 0, skipped: 0, failed: 0 };
  if (!env?.USER_PROGRESS) return { ...result, skipped: "no_kv" };
  if (!env?.VAPID_PUBLIC_KEY || !env?.VAPID_PRIVATE_KEY) {
    return { ...result, skipped: "no_vapid_keys" };
  }

  const listed = await env.USER_PROGRESS.list({ prefix: PUSH_SUB_PREFIX, limit: 1000 });
  for (const key of listed?.keys || []) {
    result.scanned += 1;
    const record = await env.USER_PROGRESS.get(key.name, { type: "json" }).catch(() => null);
    if (!record || !reminderDue(record, nowMs)) continue;
    result.due += 1;

    // Do not ring a learner who already practised. The progress record carries
    // the last write time; a record without one is not treated as active.
    try {
      const progress = await env.USER_PROGRESS.get(`progress:${record.sub}`, { type: "json" });
      const stamp = Number(progress?.updated_at || progress?.last_sync_at || 0);
      if (Number.isFinite(stamp) && stamp > 0 && nowMs - stamp < ACTIVE_TODAY_HOURS * 3600 * 1000) {
        result.skipped += 1;
        continue;
      }
    } catch {}

    try {
      const outcome = await sendReminder(record, env, fetchImpl);
      if (outcome === "sent") {
        result.sent += 1;
        await env.USER_PROGRESS.put(
          key.name,
          JSON.stringify({ ...record, last_sent_at: nowMs }),
        );
      } else if (outcome === "gone") {
        result.pruned += 1;
        await removeSubscription(record.sub, String(key.name).slice(`${PUSH_SUB_PREFIX}${record.sub}:`.length), env);
      } else {
        result.failed += 1;
        console.log("[push:fail]", JSON.stringify({ sub: record.sub, outcome }));
      }
    } catch (error) {
      result.failed += 1;
      console.log("[push:error]", JSON.stringify({ sub: record.sub, message: String(error?.message || error).slice(0, 120) }));
    }
  }
  return result;
}
