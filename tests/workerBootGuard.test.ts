import { describe, expect, it } from 'vitest';
import worker from '../cloudflare-unified-worker';

/**
 * The worker's outermost answer.
 *
 * `handleRequest` has its own try/catch, but the checks before it (origin parse,
 * body size, maintenance flag) run outside. An exception there used to reach the
 * browser as Cloudflare's HTML error page: the app cannot read that, so a learner
 * saw a broken screen with no sentence and no retry. The wrapper now answers
 * JSON 500 for anything that escapes, which is what these tests pin.
 */

describe('the worker never answers with an HTML error page', () => {
  it('turns a throw before the router into a JSON 500', async () => {
    // An env property that throws is the smallest way to throw before the
    // router's try: getCorsHeaders reads ALLOWED_ORIGINS first thing.
    const env: Record<string, unknown> = {};
    Object.defineProperty(env, 'ALLOWED_ORIGINS', {
      get() {
        throw new Error('boom');
      },
    });

    const res = await worker.fetch(new Request('https://worker.test/health'), env as never);
    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json();
    expect(body.error).toBe('server_error');
    // Arabic, because the app shows this line to a learner.
    expect(String(body.message)).toMatch(/[؀-ۿ]/);
  });

  it('still answers JSON 500 when the error path itself has no database', async () => {
    const env: Record<string, unknown> = {};
    Object.defineProperty(env, 'ALLOWED_ORIGINS', {
      get() {
        throw new Error('boom');
      },
    });
    // No DB binding: recordError and the second getCorsHeaders must not throw.
    const res = await worker.fetch(new Request('https://worker.test/health'), env as never);
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe('server_error');
  });
});
