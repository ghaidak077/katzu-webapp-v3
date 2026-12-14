# Data safety — what must never be lost, and what protects it

Three things can be lost: a **paid plan**, a learner's **progress**, and a
**lesson**. Each has a different home, a different failure mode, and a different
floor under it. This page is the map; it is not a promise that nothing can go
wrong.

## 1. Where each fact lives

| Fact | Authoritative home | Copy / floor |
|---|---|---|
| Paid plan (expiry) | KV `REDEEMED_CODES.account:<sub>` | D1 `redeemed_codes_ledger` (one row per code), `referral_payouts`, `referral_lesson_payouts` → **replayed** when the KV record is missing |
| Redeemed code | D1 `redeemed_codes_ledger` (PRIMARY KEY = code) + KV `code:<code>` | a duplicate insert is the double-spend guard |
| Email → account | KV `email_index:<email>` | D1 `users` |
| Progress, XP, streak, mistakes | D1 `sync_revisions` (`rev` + `payload`) | KV `progress:<sub>` is a cache; the device keeps its own copy in Dexie |
| Free-conversation allowance | D1 `trial_quota_ledger` | KV counters |
| Sign-in | KV `session:<token>` + `sessions_by_sub:<sub>` (30 days) | — expired sessions deliberately do not survive |

The rule behind the table: **a cache may be lost, a ledger may not.** Anything
whose loss would cost a learner money or work must be rebuildable from a row that
is only ever appended.

## 2. The protections that are in the code

1. **A missing plan record is rebuilt, never assumed dead.** If
   `account:<sub>` is absent, `rebuildAccountSubscription`
   (`cloudflare-unified-worker.js`) replays the D1 ledgers in date order and
   writes the answer back. It never overwrites a record that exists — an admin
   extension has no ledger row. Pinned by `tests/entitlementRebuild.test.ts`.
2. **A dead session is not an answer.** `/check-status` answers a dead token with
   **401**, and the client treats any error body as "not answered", so a network
   or auth failure can never rewrite a plan. Pinned by `tests/workerSecurity.test.ts`
   and `tests/workerClient.test.ts`.
3. **Progress is merged, never replaced.** `/progress/sync` merges commutatively,
   commits only while the revision it read is still current, and retries on a
   conflict; a stale device cannot drop another device's sessions.
4. **Schema changes are additive.** Every Dexie migration (`katzuDb.ts` v1→v9)
   adds a table, an index or a default field; none deletes a row, and
   `initializeDatabaseSeed` writes only when there is no user row at all.
5. **A code is spent once.** The D1 primary key on `redeemed_codes_ledger` is the
   claim; a concurrent redemption loses the INSERT instead of paying twice.
6. **A crash still answers JSON.** The Worker's outermost `fetch` catches anything
   that escapes the router (origin parse, body size) and returns `500
   {"error":"server_error"}` with an Arabic line, so the app reads an answer it
   can act on instead of an HTML error page. Pinned by
   `tests/workerBootGuard.test.ts`.
7. **No upstream can hold a request open.** Google token check (5 s) and each
   push delivery (10 s) carry an `AbortSignal` deadline; a slow Google fails one
   sign-in and a silent push service costs one reminder, not the cron pass.
   Pinned by `tests/pushReminder.test.ts`.

## 3. The snapshot you can take any time

```bash
npm run backup:data
```

Read-only. Writes `backups/<UTC stamp>/` with one JSON file per D1 table, the KV
entitlement keys (`account:`, `code:`, `email_index:`, `referred-by:`,
`referrals:`, `consent:`), and a `MANIFEST.json` of counts and anything that could
not be read. Session keys are deliberately excluded: a copy of live sessions is a
security problem, not a backup. Run it **before** any risky change (a restore, a
schema migration, a content load).

## 4. Restore — in this order, and stop when it is right

1. **Check before restoring.** `npm run check:drift`, then `GET /health`, then one
   `POST /check-status` with a real device. Most "lost" data is a broken read, not
   a lost row.
2. **D1 comes first.** Cloudflare keeps 30 days of time travel:

   ```bash
   npx wrangler d1 time-travel info katzu-content
   npx wrangler d1 time-travel restore katzu-content --timestamp=<ISO from info>
   ```

   A restore is a new write, not an undo: take a snapshot first, and write down the
   timestamp you used.
3. **KV second, and only the missing keys.** A plan record is re-creatable by the
   replay in §2.1 (delete the broken key and let the next request rebuild it) or by
   writing the value out of the newest `kv-redeemed-codes.json`.
4. **Never** clear a namespace to "reset" it. There is no undo for a KV delete;
   there is an undo for a D1 row.

## 5. Honest limits

- **A lost device is not a lost learner**: progress returns on sign-in from D1,
  but anything the device never synced (offline, killed tab) is only on that
  device. `sync_queue` retries while the app runs.
- **Local-only records**: analytics events, diagnostics logs and the push
  subscription are not backed up anywhere; they are replaced, not restored.
- **Referral history in KV** (`referrals:<sub>`) has no D1 mirror. The payout
  itself is in `referral_payouts`; the display list can be lost.
- **No automated snapshot yet.** `npm run backup:data` is a command a human runs.
  A weekly cron into R2 would need an R2 bucket and an owner decision.
