import { describe, expect, it } from 'vitest';
import { rebuildAccountSubscription } from '../cloudflare-unified-worker';

/**
 * The paid plan used to have exactly one home: `REDEEMED_CODES.account:<sub>`.
 * A KV namespace cleared by mistake, a snapshot restored from before the
 * purchase, or one stray delete would turn a paying learner into a free one with
 * no trace anywhere. The payments are append-only in D1, so this replay is the
 * floor under that key — and the tests below pin the two rules that make it safe:
 * it rebuilds the whole window, and it never overwrites a record that exists.
 */

class MemoryKv {
  store = new Map<string, string>();
  async get(key: string) {
    return this.store.has(key) ? (this.store.get(key) as string) : null;
  }
  async put(key: string, value: string) {
    this.store.set(key, value);
  }
  async delete(key: string) {
    this.store.delete(key);
  }
  async list({ prefix = '' }: { prefix?: string } = {}) {
    return {
      keys: [...this.store.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
    };
  }
}

function fakeDb(tables: {
  codes?: Array<{ months: number; redeemed_at: string }>;
  purchases?: string[];
  lessons?: string[];
}) {
  return {
    prepare(sql: string) {
      const statement = {
        bind: () => statement,
        all: async () => {
          if (sql.includes('redeemed_codes_ledger')) {
            return { results: (tables.codes || []).map((row) => ({ ...row })) };
          }
          if (sql.includes('referral_lesson_payouts')) {
            return { results: (tables.lessons || []).map((awarded_at) => ({ awarded_at })) };
          }
          if (sql.includes('referral_payouts')) {
            return { results: (tables.purchases || []).map((awarded_at) => ({ awarded_at })) };
          }
          return { results: [] };
        },
        run: async () => ({ success: true }),
        first: async () => null,
      };
      return statement;
    },
    batch: async () => [],
  };
}

const account = { sub: '116221802177793895470', email: 'owner@example.com' };

describe('a paid plan can be rebuilt from the payment ledger', () => {
  it('replays one code into the same expiry the purchase created', async () => {
    const kv = new MemoryKv();
    const env = {
      REDEEMED_CODES: kv,
      DB: fakeDb({ codes: [{ months: 12, redeemed_at: '2026-09-25T09:28:05.082Z' }] }),
    };
    const record = await rebuildAccountSubscription(account, env as never);
    expect(record?.expiresAt).toBe('2027-09-25T09:28:05.082Z');
    // The KV record is written back, so the next read is cheap again.
    expect(JSON.parse(String(await kv.get('account:116221802177793895470')))).toMatchObject({
      expiresAt: '2027-09-25T09:28:05.082Z',
      rebuilt_from_ledger: true,
    });
  });

  it('stacks two codes that were bought months apart', async () => {
    const kv = new MemoryKv();
    const env = {
      REDEEMED_CODES: kv,
      DB: fakeDb({
        codes: [
          { months: 1, redeemed_at: '2026-01-10T10:00:00.000Z' },
          { months: 2, redeemed_at: '2026-03-10T10:00:00.000Z' },
        ],
      }),
    };
    const record = await rebuildAccountSubscription(account, env as never);
    // The second code starts after the first one ends, never from its own date.
    expect(record?.expiresAt).toBe('2026-05-10T10:00:00.000Z');
  });

  it('adds a referral month and the first-lesson days', async () => {
    const kv = new MemoryKv();
    const env = {
      REDEEMED_CODES: kv,
      DB: fakeDb({
        codes: [{ months: 1, redeemed_at: '2026-01-10T10:00:00.000Z' }],
        purchases: ['2026-01-20T10:00:00.000Z'],
        lessons: ['2026-01-15T10:00:00.000Z'],
      }),
    };
    const record = await rebuildAccountSubscription(account, env as never);
    // 1 month → 2026-02-10, +3 days → 2026-02-13, +1 referral month → 2026-03-13.
    expect(record?.expiresAt).toBe('2026-03-13T10:00:00.000Z');
  });

  it('never overwrites a subscription record that already exists', async () => {
    // An admin extension has no ledger row, so a replay must not touch a live row.
    const kv = new MemoryKv();
    await kv.put('account:116221802177793895470', JSON.stringify({ expiresAt: '2030-01-01T00:00:00.000Z' }));
    const env = {
      REDEEMED_CODES: kv,
      DB: fakeDb({ codes: [{ months: 1, redeemed_at: '2026-01-10T10:00:00.000Z' }] }),
    };
    expect(await rebuildAccountSubscription(account, env as never)).toBeNull();
    expect(JSON.parse(String(await kv.get('account:116221802177793895470'))).expiresAt).toBe(
      '2030-01-01T00:00:00.000Z',
    );
  });

  it('invents nothing when the ledgers have no purchase', async () => {
    const kv = new MemoryKv();
    const env = { REDEEMED_CODES: kv, DB: fakeDb({}) };
    expect(await rebuildAccountSubscription(account, env as never)).toBeNull();
    expect(await kv.get('account:116221802177793895470')).toBeNull();
  });

  it('stays silent with no D1 or no KV instead of guessing a plan', async () => {
    expect(await rebuildAccountSubscription(account, { REDEEMED_CODES: new MemoryKv() } as never)).toBeNull();
    expect(await rebuildAccountSubscription(account, { DB: fakeDb({}) } as never)).toBeNull();
  });
});
