#!/usr/bin/env node
/**
 * A read-only snapshot of everything a learner would lose.
 *
 * WHY THIS EXISTS
 * Progress and subscriptions live in two places the repository does not keep:
 * D1 (`sync_revisions` holds the authoritative progress payload, the ledgers hold
 * every payment) and KV (`account:<sub>` holds the live subscription). A bad
 * deploy, a cleared namespace or a mistake in the dashboard can take them out of
 * reach, and "we can rebuild it" is only true if there is something to rebuild
 * from. This writes that something, to a folder on the owner's disk.
 *
 * WHAT IT DOES NOT DO
 * It never writes to D1 or KV: only SELECT and key reads (`--remote`, read-only
 * by construction). It skips credential-shaped keys (`session:*`,
 * `sessions_by_sub:*`) on purpose — a backup of the repo must not become a file
 * of live sessions.
 *
 * USAGE
 *   npm run backup:data              # → backups/<UTC stamp>/
 *   node scripts/backup-data.mjs     # same, from any directory in the repo
 *
 * Needs an authenticated `wrangler` (the same login a deploy uses).
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const D1_DATABASE = 'katzu-content';
const KV_REDEEMED_CODES = '2c60d78d9cbf4f5fa93c620043afb404';

/** Every table that holds a learner's own data or a payment. */
const TABLES = [
  'users',
  'sync_revisions',
  'redeemed_codes_ledger',
  'trial_quota_ledger',
  'referral_payouts',
  'referral_lesson_payouts',
  'generated_codes',
  'commissions',
  'affiliates',
  'crypto_orders',
  'conversations',
  'conversation_attempts',
];

/**
 * The KV prefixes that decide what a learner may do. Sessions are deliberately
 * absent: they expire by themselves and a copy of them is a security problem,
 * not a backup.
 */
const KV_PREFIXES = ['account:', 'code:', 'email_index:', 'referred-by:', 'referrals:', 'consent:'];

/**
 * The wrangler CLI, run through this Node binary.
 *
 * `npx` cannot be spawned on Windows without a shell (spawnSync EINVAL), and
 * putting a shell between us and a value read out of a database is how a quote
 * becomes a command. Running wrangler's own entry file with argv avoids both.
 */
const WRANGLER_ENTRY = join(process.cwd(), 'node_modules', 'wrangler', 'bin', 'wrangler.js');

function wrangler(args) {
  return execFileSync(process.execPath, [WRANGLER_ENTRY, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function d1Rows(table) {
  const out = wrangler(['d1', 'execute', D1_DATABASE, '--remote', '--json', '--command', `SELECT * FROM ${table}`]);
  const parsed = JSON.parse(out);
  // `wrangler d1 execute --json` answers an array of result sets.
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  return Array.isArray(first?.results) ? first.results : [];
}

function kvKeys(prefix) {
  const out = wrangler(['kv', 'key', 'list', '--namespace-id', KV_REDEEMED_CODES, '--remote', '--prefix', prefix]);
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed.map((entry) => entry.name) : [];
}

function kvValue(name) {
  return wrangler(['kv', 'key', 'get', name, '--namespace-id', KV_REDEEMED_CODES, '--remote']).trim();
}

const stamp = new Date().toISOString().slice(0, 16).replace(/[:]/g, '-');
const dir = join('backups', stamp);
mkdirSync(dir, { recursive: true });

const manifest = { taken_at: new Date().toISOString(), database: D1_DATABASE, tables: {}, kv: {}, errors: [] };

for (const table of TABLES) {
  try {
    const rows = d1Rows(table);
    writeFileSync(join(dir, `d1-${table}.json`), JSON.stringify(rows, null, 2));
    manifest.tables[table] = rows.length;
  } catch (error) {
    // A table that does not exist yet is not a failed backup; it is a fact about
    // the deploy. It is recorded rather than swallowed.
    manifest.errors.push(`d1 ${table}: ${String(error?.stderr || error?.message || error).split('\n')[0]}`);
  }
}

const kvDump = {};
for (const prefix of KV_PREFIXES) {
  try {
    for (const name of kvKeys(prefix)) {
      kvDump[name] = kvValue(name);
    }
  } catch (error) {
    manifest.errors.push(`kv ${prefix}: ${String(error?.stderr || error?.message || error).split('\n')[0]}`);
  }
}
writeFileSync(join(dir, 'kv-redeemed-codes.json'), JSON.stringify(kvDump, null, 2));
manifest.kv.redeemed_codes_keys = Object.keys(kvDump).length;

writeFileSync(join(dir, 'MANIFEST.json'), JSON.stringify(manifest, null, 2));

const tableCount = Object.values(manifest.tables).reduce((sum, count) => sum + count, 0);
console.log(`Backup written to ${dir}`);
console.log(`  D1 rows: ${tableCount} across ${Object.keys(manifest.tables).length} tables`);
console.log(`  KV entitlement keys: ${manifest.kv.redeemed_codes_keys}`);
if (manifest.errors.length) {
  console.log('  Not captured (recorded in MANIFEST.json):');
  for (const line of manifest.errors) console.log(`    ${line}`);
  process.exitCode = 1;
}
