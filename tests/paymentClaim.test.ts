import { describe, expect, it } from 'vitest';
import worker from '../cloudflare-unified-worker';
import pricingConfig from '../pricing.config.json';

/**
 * The manual Sham Cash claim, filed from inside the app.
 *
 * The transfer happens in a wallet this code cannot see, so the learner reports
 * the transfer number and the server files it against the signed-in account. These
 * tests pin the three things that must not drift: a claim needs an account, it
 * names a real plan, and it refuses anything that is not a transfer number.
 */

type Row = Record<string, unknown>;

function makeEnv() {
  const claims: Row[] = [];
  const db = {
    claims,
    prepare(sql: string) {
      const norm = sql.replace(/\s+/g, ' ').trim();
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              if (/COUNT\(\*\)/i.test(norm)) {
                return {
                  c: claims.filter(
                    (row) => row.user_id === args[0] && Number(row.created_at) > Number(args[1]),
                  ).length,
                };
              }
              return null;
            },
            async run() {
              if (/INSERT INTO payment_claims/i.test(norm)) {
                claims.push({
                  id: args[0],
                  user_id: args[1],
                  email: args[2],
                  plan: args[3],
                  months: args[4],
                  amount_cents: args[5],
                  transaction_id: args[8],
                  status: args[10],
                  created_at: args[11],
                });
              }
              return { success: true };
            },
            async all() {
              return { results: claims.filter((row) => row.user_id === args[0]) };
            },
          };
        },
        async run() {
          return { success: true };
        },
      };
    },
    async batch(statements: { run(): Promise<unknown> }[]) {
      return Promise.all(statements.map((statement) => statement.run()));
    },
  };
  return {
    TEST_MODE: true,
    GOOGLE_CLIENT_ID: 'client-id',
    HMAC_SECRET: 'test-hmac-secret',
    ADMIN_SECRET: 'a-long-enough-admin-secret-value',
    REDEEMED_CODES: {
      values: new Map<string, string>(),
      async get(key: string) {
        return this.values.get(key) || null;
      },
      async put(key: string, value: string) {
        this.values.set(key, value);
      },
      async delete(key: string) {
        this.values.delete(key);
      },
    },
    USER_PROGRESS: {
      values: new Map<string, string>(),
      async get(key: string) {
        return this.values.get(key) || null;
      },
      async put(key: string, value: string) {
        this.values.set(key, value);
      },
      async delete(key: string) {
        this.values.delete(key);
      },
    },
    DB: db,
  };
}

function token(sub: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    sub,
    email: `${sub}@test.dev`,
    aud: 'client-id',
    iss: 'https://accounts.google.com',
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.signature`;
}

function claim(env: ReturnType<typeof makeEnv>, body: Record<string, unknown>, sub = 'buyer'): Promise<Response> {
  return worker.fetch(
    new Request('https://worker.test/payment/claim', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token(sub)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env as never,
  ) as Promise<Response>;
}

describe('a paid learner reports the Sham Cash transfer from inside the app', () => {
  it('stores the claim with the plan amount, for the signed-in account', async () => {
    const env = makeEnv();
    const response = await claim(env, { plan: 'halfyear', transactionId: '704182365', payerName: 'Sara' });
    const body = (await response.json()) as { ok?: boolean; status?: string; activationHours?: number };

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.status).toBe('pending');
    expect(body.activationHours).toBe(pricingConfig.activationHours);
    expect(env.DB.claims).toHaveLength(1);
    expect(env.DB.claims[0].user_id).toBe('buyer');
    expect(env.DB.claims[0].plan).toBe('halfyear');
    expect(env.DB.claims[0].amount_cents).toBe(4999);
    expect(env.DB.claims[0].transaction_id).toBe('704182365');
  });

  it('accepts the number with a leading # and spaces, as the wallet shows it', async () => {
    const env = makeEnv();
    const response = await claim(env, { plan: 'monthly', transactionId: '#704 182 365' });
    expect(response.status).toBe(200);
    expect(env.DB.claims[0].transaction_id).toBe('704182365');
  });

  it('needs an account: an anonymous claim cannot become a subscription', async () => {
    const env = makeEnv();
    const response = await worker.fetch(
      new Request('https://worker.test/payment/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: 'monthly', transactionId: '704182365' }),
      }),
      env as never,
    );
    expect(response.status).toBe(401);
    expect(env.DB.claims).toHaveLength(0);
  });

  it('refuses an unknown plan and a number that is not a number', async () => {
    const env = makeEnv();
    const unknownPlan = await claim(env, { plan: 'lifetime', transactionId: '704182365' });
    expect(unknownPlan.status).toBe(400);

    const notANumber = await claim(env, { plan: 'monthly', transactionId: 'I paid yesterday' });
    expect(notANumber.status).toBe(400);

    expect(env.DB.claims).toHaveLength(0);
  });
});
