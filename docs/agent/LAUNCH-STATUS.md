# LAUNCH-STATUS — closed-beta readiness

**Scope, stated plainly: this is a *closed-beta go-live*, not a public launch.** The
product is free / code-only: there is no working payment path in the app (by design,
the sales site owns crypto checkout and its provider keys are absent), no store
listing, no custom domain, and no paid marketing. What "ready" means here is *a
cohort of 30–50 invited Arabic-speaking learners can be handed the app and use it
without an agent in the loop*. Everything that a public, paid launch would need is
listed separately as **OWNER-ONLY** or **BLOCKED** so it is not mistaken for done.

- Audited at commit **`c7ab71b`** (V17 tree) under V18; CI run **`36570416704`** green
  (verify · e2e · secret-scan).
- App `https://katzu-webapp-v3.pages.dev` · worker `https://katzu-test.ghaidakalosh008.workers.dev`
  · sales `https://katzu-sales.pages.dev`.
- Live content after the V18 load: **15 scenarios / 221 vocabulary / 111 phrases / 22 grammar**.
- **Latest deploy (V38, 2026-10-04):** `main` = `93653dc` · worker `4d34c8eb-6047-4b4a-a859-cea43d673e1f` ·
  Pages production `ef91fad7-f5d9-4764-8e7f-f93952808bdb` serving `assets/index-DHO4J2Da.js`. Live
  content re-measured read-only this run: **49 scenarios / 531 vocabulary / 73 grammar**. Current
  status and verification: [EXCELLENCE-STATUS](EXCELLENCE-STATUS.md); rollback refs: worker
  `66e1c99d-b8aa-4f93-ba05-2a8b60270c88`, Pages `d1d9c23b-f4e7-4965-8b42-360512f89052`.

**How to read the status column**

| Status | Meaning |
| --- | --- |
| **READY** | verified in V18 by a command whose output is quoted here, and nothing owner-side is needed to keep it true |
| **OWNER-ONLY** | it works or is merely unconfigured, and only the owner holds the account/identity/money/legal decision to change it |
| **BLOCKED** | it is broken or cannot be verified, and it gates the beta |

---

---

The closed-beta readiness audit (sections 1–9, V18/V29 era) now lives in
[ARCHIVE-LAUNCH-STATUS.md](ARCHIVE-LAUNCH-STATUS.md). The records below are the
current deploys.

## Deploy record — 2026-12-13 (greeting revert + experience fixes)

Gate: `npm run verify -- --ci --e2e` → **OK, 16/16** (212 unit files / 2,942 tests;
Playwright 188 passed / 11 skipped). One stale probe expectation was fixed to match
the shipped «ابدأ {العنوان} — {المرحلة}» button name; it is the only test edit.

| Asset | Recorded id | Rollback |
| --- | --- | --- |
| Worker `katzu-test` | **`6712d671-9806-447f-8acb-ed427d1a610e`**, roleplay prompt **v12** (`npm run check:drift` exit 0) | `npx wrangler rollback 0f6be797-513f-493b-bd36-878686ecf178` |
| App (Pages `katzu-webapp-v3`) | deployment **`792aa5e0`**, bundle `assets/index-Cxb3WFif.js`, live on `katzuai.com` (200) | Pages → Deployments → the previous deployment |

Verified live after the deploy: `/health` `status:healthy, ready:true, d1:ok, kv:ok,
roleplay_prompt_version:12` · `POST /auth/session` → `400 {"error":"missing_id_token"}` ·
CORS preflight for `Origin: https://katzuai.com` → `200` with the origin echoed ·
the bundle carries `https://katzu-test.ghaidakalosh008.workers.dev` · «نهارك سعيد»
is in the shipped chunk and «طاب يومك» appears in no file under `dist/assets`.

Also in this pass: `react-router-dom` 7.18.4 → 7.18.7, which clears the two high
advisories; `npm audit --omit=dev --audit-level=high` now reports **0**.

**Caught before it stuck:** the first Pages upload carried the e2e placeholder worker
origin (`https://e2e-worker.test`), because the Playwright webServer builds `dist` with
its own `VITE_WORKER_URL`. Rebuilt with `npx vite build` and redeployed. A Pages deploy
must rebuild `dist` after any `--e2e` run, never reuse the tree the suite left behind.

## Deploy record — 2026-12-14 (web push daily reminder)

- Gate: `npm run verify -- --ci --e2e` → **VERIFY OK — 16/16 steps passed in 1141.5s**.
- Secret: `VAPID_PRIVATE_KEY` set on `katzu-test` (generated locally, never printed, temp file deleted).
  The public half is `VAPID_PUBLIC_KEY` in `wrangler.toml` and `VITE_VAPID_PUBLIC_KEY` in `.env.production`;
  `tests/pushReminder.test.ts` fails the gate if the two drift.
- Worker: `katzu-test` version `b0168a70-4b4e-41f0-9c67-111a04259568`; triggers live: `47 4 * * *`
  (retention sweep) and `17 * * * *` (reminder pass).
- App: Pages `katzu-webapp-v3`, deployment `0a20bbdb`, bundle `assets/index-CIuwLk2B.js`.
- Live probes: `/health` healthy (d1+kv ok, `roleplay_prompt_version:12`); `POST /push/subscribe` and
  `POST /push/status` with no token → `401 {"error":"unauthenticated"}`; CORS preflight from
  `https://katzuai.com` → 200 echoing that origin; `https://katzuai.com/sw.js` carries
  `importScripts("push-sw.js")`; `/push-sw.js` → 200 (2636 bytes, carries the `katzu-daily` tag);
  home 200 on both `katzuai.com` and `katzu-webapp-v3.pages.dev`; the served bundle carries the VAPID
  public key.
- Rollback: worker to the previous version id; app via Pages → Deployments → previous. To stop every
  reminder without touching the app, delete the `17 * * * *` line from `wrangler.toml` and redeploy.
- **Not verified:** an actual notification arriving on a phone — that needs a real device, a granted
  permission and a learner who turned the switch on.

## Bug fix + deploy — 2026-12-14 (Pro shown as free plan)

**Symptom.** The owner's account showed «الخطة المجانية» on open, though the subscription is live.

**Measured cause.** `REDEEMED_CODES.account:116221802177793895470` = `{"expiresAt":"2027-09-25T09:28:05.082Z"}`
(still active), while `sessions_by_sub:116221802177793895470` was **empty** — every 30-day session had
expired. `/check-status` answered a dead token with `200 {active:false, reason:"invalid_id_token"}`; the
client reads `res.ok` as "the server answered", so `reconcileEntitlement` wrote `isSubscriptionActive:false`
over a paid plan. Same class as the progress routes' old 200-with-an-error-body bug.

**Fix.** Server: a dead/expired token on `/check-status` → `401 {error, code:"UNAUTHENTICATED", active:false}`
(missing token still 400). Client: `checkSubscriptionStatus` returns `checked:false` for any body carrying
`error`/`reason`, so an unanswered question can never rewrite the stored plan.
Tests: `workerSecurity.test.ts` (401 + code) and `workerClient.test.ts` (no downgrade + `reconcileEntitlement` → null).

**Deployed.** Worker `katzu-test` version `41db2197-75b2-4632-92d9-e77a62f4db4d`; Pages deployment
`1e076714`, bundle `assets/index-B3sUswi.js`. Live probe: dead token → `401
{"error":"invalid_id_token","code":"UNAUTHENTICATED","active":false}`; no token → 400 unchanged.

**Still needed on the device.** The stored row says free and the session is dead, so the learner must sign
in once more (Profile → sign out → Google). Sign-in re-reads the server and writes the real plan.

## Data safety — 2026-12-14

- **New floor under a paid plan:** `rebuildAccountSubscription` replays
  `redeemed_codes_ledger`, `referral_payouts` and `referral_lesson_payouts` when
  `REDEEMED_CODES.account:<sub>` is missing, and writes the answer back. It never
  overwrites an existing record (an admin extension has no ledger row).
- **Snapshot command:** `npm run backup:data` → `backups/<UTC stamp>/` (12 D1 tables,
  23 entitlement keys on the first run). Read-only; sessions excluded.
- **Map and restore order:** `docs/agent/DATA-SAFETY.md`.
- Gates: `tsc` clean, `npx vitest run` **2967 passed / 214 files** (incl. the new
  `tests/entitlementRebuild.test.ts`). Worker deployed as
  `52db1ba5-7843-42ac-827a-6c47ffea0b92`; `/health` healthy; dead token on
  `/check-status` still 401. Browser suite not run for this worker-only change.

## Launch gate — 2026-12-14 (final pre-launch pass)

Command: `npm run verify -- --ci --e2e` → **VERIFY OK — 16/16 steps passed in 1426.8 s**
(types app + e2e, unit suite **2970 tests**, design audit, contrast, production build,
five content audits, simplicity budget, `npm audit` 0, browser suite **1225 s, exit 0**,
syntax **88 files**). Docs budget: **109 budgeted, 2 exempt, 0 over**.

What the tree carries that the live worker does not yet:

- **A crash still answers JSON.** The outermost `fetch` catches anything that escapes
  the router → `500 {"error":"server_error"}` with one Arabic line. `tests/workerBootGuard.test.ts`.
- **No upstream holds a request open.** Google `tokeninfo` 5 s, each push delivery 10 s
  (`AbortSignal`). `tests/pushReminder.test.ts`.
- Plus the web push daily reminder, the entitlement rebuild and `npm run backup:data`
  (all listed above).

The `--e2e` run leaves `dist` built with the e2e placeholder worker origin. Rebuilt with
`npx vite build` after the run; checked: `dist/assets/index-B3sUwswi.js` carries
`katzu-test.ghaidakalosh008.workers.dev` and no `e2e-worker.test` string.

Live read-only probes this pass: `/health` `status:healthy, ready:true, d1:ok, kv:ok,
roleplay_prompt_version:12` · `katzuai.com` 200 · `katzu-webapp-v3.pages.dev` 200 ·
`/sitemap.json` 200 · `/push-sw.js` 200.

### Deploy — 2026-12-14, owner approved

| Asset | Recorded id | Rollback |
| --- | --- | --- |
| Worker `katzu-test` | **`8887ff55-f125-48d8-9011-2a339a9c93a4`** (cron `47 4 * * *` + `17 * * * *` live) | `npx wrangler rollback 52db1ba5-7843-42ac-827a-6c47ffea0b92` |
| App (Pages `katzu-webapp-v3`) | deployment **`b274d746`**, bundle `assets/index-B3sUwswi.js` (same bundle as `1e076714`: the client did not change in this pass) | Pages → Deployments → the previous deployment |

Probed live after the deploy: `/health` healthy (d1+kv ok, prompt v12) · `POST /push/status` with no
token → `401 {"error":"unauthenticated","code":"UNAUTHENTICATED"}` · `POST /check-status` with a dead
token → `401 {"error":"invalid_id_token","code":"UNAUTHENTICATED","active":false}` · CORS preflight from
`https://katzuai.com` → 200 · `katzuai.com` and `katzu-webapp-v3.pages.dev` home → 200.

**Not verified:** the JSON 500 guard under a real crash (the gate pins it by unit test only), an actual
reminder arriving on a phone, and a real Google sign-in.

### Sham Cash — manual payments, 2026-12-14

One wallet, published once in `pricing.config.json` (`shamCash`) and read by the Worker and the site
build: QR `website/assets/pay/sham-cash-qr.jpg`, address `dddbfc1ad52c631fb20482b9d4fc8d50`. No holder
name is shown anywhere.

The flow is inside the app: the learner pays in the Sham Cash app, comes back and enters the transfer
number (رقم العملية) on the paywall. `POST /payment/claim` stores it in D1 `payment_claims` for the
signed-in account and writes a `payment_claim` row to `activity_log`, which the owner reads in the admin
Audit tab. The owner checks the wallet, mints a code, and sends it; the learner redeems it in the same app
through `/verify`. `/payment/claims` keeps the card saying «pending» after a reload. No screenshot, no
email draft, no sales page needed.

Verified locally: 4 claim tests (`tests/paymentClaim.test.ts`), 176 worker/price tests, `tsc`, the site
build, `check:launch`, docs budget, i18n coverage, `appmap` guards. **Not verified:** a real claim with a
real Google session and a real Sham Cash transfer, and a browser look at the new card.

### Sham Cash deploy — 2026-12-14, owner approved

| Asset | Recorded id | Rollback |
| --- | --- | --- |
| Worker `katzu-test` | **`d4c7aca5-2a43-426a-9479-0b8365a62d9d`** | `npx wrangler rollback 8887ff55-f125-48d8-9011-2a339a9c93a4` |
| Site (Pages `katzu-landing`) | deployment **`35eb23b7`** | Pages → Deployments → the previous one |
| App (Pages `katzu-webapp-v3`) | deployment **`3b44c432`** | Pages → Deployments → `b274d746` |

Probed live: `/pricing` answers `pay.shamCash` with the wallet and no holder name · `POST /payment/claim`
and `GET /payment/claims` without a token → `401 {"error":"unauthenticated","code":"UNAUTHENTICATED"}` ·
`website.katzuai.com/pricing` 200, carries the wallet and no holder name · the QR file answers 200
`image/jpeg`, 84,505 B · `katzuai.com` 200 and the live chunk `assets/PaywallScreen-4g9Bp9wz.js` carries
`/payment/claim` and `/payment/claims`.

**Not verified:** a real claim from a signed-in phone, a real Sham Cash transfer, and a look at the new
card in a browser — the card's layout is checked by types only.

### Redeem link in the code message — 2026-12-14

`PUBLIC_APP_URL` was empty on the worker, so the admin dashboard's "copy message" helper sent a
buyer the activation code with **no link** — the one step the owner performs by hand after checking the
wallet. It is now `https://katzuai.com` in `wrangler.toml`, so the message carries
`https://katzuai.com/subscription?code=XXXX`, and that path is already the app's redemption screen
(`SubscriptionRedemptionScreen` reads `?code=`). The worker reads the same host the app build takes from
`.env.production`, so the two cannot disagree.

`scripts/check-launch.mjs` also measured the wrong thing: it read only the shell environment, so it
reported `VITE_PUBLIC_APP_URL` as unset while the production build had been setting it all along, and it
counted the `OWNER_FILL` constant's own definition as a shipped placeholder. It now falls back to
`.env.production` and skips the token definition, so `npm run check:launch:strict` is **green (exit 0)** —
a gate that could never pass is not a gate.

Gate: `npm run verify -- --ci` → **VERIFY OK 15/15 in 178.9 s**; `tests/trustContent.test.ts` 10/10.
Worker `katzu-test` → **`93aa9b0f-8e47-4e6d-be67-52ce0301b3fb`** (`env.PUBLIC_APP_URL ("https://katzuai.com")`
confirmed in the deploy output). Rollback: `npx wrangler rollback d4c7aca5-2a43-426a-9479-0b8365a62d9d`.
**Not verified:** the message as pasted from the live dashboard — the panel needs the admin secret.

App redeploy, 2026-12-14: Pages `katzu-webapp-v3` deployment **`062d9fff`**, bundle `assets/index-DmeoM_1v.js`,
paywall chunk `assets/PaywallScreen-CCQm0Yte.js` (carries `/payment/claim` and `/payment/claims`). Worker
`d4c7aca5` and site `35eb23b7` are unchanged. The card now uses the shared Button, keeps the price
left-to-right (`$49.99`), and sizes the QR with a style rather than an arbitrary class.

### Launch-audit deploy — 2026-12-16, owner approved

`5f8ec39` (36 files: UI-language content, daily review on an empty queue, one daily mission on Home and
Path, simpler welcome screen, paywall retry, 44 px chips). Worker untouched. Gate
`npm run verify -- --ci --e2e` → **VERIFY OK — 16/16 steps passed in 1730.6 s**.

| Asset | Recorded id | Rollback |
| --- | --- | --- |
| App (Pages `katzu-webapp-v3`) | deployment **`f8b494aa-d749-40d8-9339-739b826b6a7a`**, source `5f8ec39`, entry `assets/index-ClXodHyh.js` | `29bee263-0b55-45ec-9b07-7ed6d9c71026` (source `5970020`) |
| Worker `katzu-test` | unchanged `93aa9b0f-8e47-4e6d-be67-52ce0301b3fb` | — |

Verified live: `https://katzuai.com/` 200 serving `assets/index-ClXodHyh.js` (the same bundle as the new
deployment); production smoke **2 passed / 2 skipped / 0 failed**. Not verified: no visual review of the
changed screens; the production D1 content load still needs `CONTENT-LOAD-AUTHORIZED:`.
