/**
 * The one price table, fetched once and shared by every surface that shows money.
 *
 * WHY THIS IS NOT IN `pricing.ts`
 * That module is pure on purpose — its test runs in node beside the worker's own
 * pricing table, with no DOM and no Dexie. A network cache and a React hook
 * cannot live there without dragging the whole client into a pure test, so the
 * retrieval sits here and `pricing.ts` keeps owning what a price *means*.
 *
 * WHAT IT REFUSES TO DO
 * It never invents, defaults, rounds or translates a number. `null` from
 * `/pricing` means the server did not say, and every caller renders no price and
 * no buy button — the same rule `PaywallScreen` has always used. A failure is
 * NOT cached: a paywall that once could not reach the server must be able to
 * recover on the next mount instead of being blank for the rest of the session.
 */

import { useCallback, useEffect, useState } from 'react';
import { workerClient } from '@/lib/api/workerClient';
import { WORKER_BASE_URL } from '@/lib/api/workerUrl';
import { priceLabel } from './pricing';

/**
 * Whether this BUILD knows where the server is.
 *
 * Two different failures were wearing one sentence. "The server did not answer"
 * is transient and the learner should try again; "this build was compiled with
 * no worker origin" is a configuration fact that will never change on retry, and
 * the old copy («السعر غير متاح الآن») sent whoever hit it looking for a network
 * fault. The check reads a compile-time constant, so it is synchronous and
 * cannot itself fail — take the argument form in tests.
 */
export function priceSourceConfigured(baseUrl: string = WORKER_BASE_URL): boolean {
  return Boolean(String(baseUrl || '').trim());
}

/** Shown where a price would be, when the build has no server to ask. */
export const PRICING_NOT_CONFIGURED_AR = 'الأسعار غير متاحة في هذا الإصدار';
/** Shown where a price would be, when the server did not answer with one. */
export const PRICING_UNAVAILABLE_AR = 'السعر غير متاح الآن';

/** One row of `GET /pricing`, exactly as the server sent it. */
export interface PriceRow {
  product: string;
  amountCents: number;
  currency: string;
  /** The region the server resolved — used for payment instructions, not price. */
  group?: string;
  cell?: number | null;
  /** The published price after the founding window, in cents. */
  futureCents?: number;
  /** How many months this plan covers. */
  months?: number;
  /** True for the pre-selected "Best value" plan. */
  recommended?: boolean;
}

/**
 * The manual Sham Cash route, exactly as `GET /pricing` sends it.
 *
 * It is not a secret — a wallet address exists to be paid into — and it travels
 * from `pricing.config.json` so the app, the site and the Worker cannot show two
 * different addresses. `null` means the route is switched off.
 */
export interface ShamCashInfo {
  method: string;
  walletId: string;
  qrPath: string;
  supportEmail: string;
  activationHours: number;
  manual: boolean;
}

export interface PricingAnswer {
  prices: PriceRow[];
  group: string;
  /** Payment routes the server says are open; absent means none. */
  pay?: { shamCash?: ShamCashInfo | null };
  currency?: string;
  cell?: number | null;
  unproven?: boolean;
  experimentEnabled?: boolean;
  /** Founding-price rules, mirrored from `pricing.config.json`. */
  foundingCap?: number;
  foundingEndsOn?: string;
  refundDays?: number;
  refundPlanIds?: string[];
  activationHours?: number;
  freeLessonsPerMonth?: number;
}

/** Only a success is remembered; see the module note on failure. */
let cached: PricingAnswer | null = null;
let resolvedOnce = false;
let inflight: Promise<PricingAnswer | null> | null = null;

/** Forgets the cached answer. Tests, and nothing else. */
export function resetPriceCache(): void {
  cached = null;
  resolvedOnce = false;
  inflight = null;
}

/**
 * The price table, from the server, once per page load.
 *
 * Concurrent callers share one request, which is what makes the three surfaces
 * agree by construction rather than by each being lucky.
 */
export function loadPricing(): Promise<PricingAnswer | null> {
  if (resolvedOnce) return Promise.resolve(cached);
  if (!inflight) {
    inflight = workerClient
      .getPricing()
      .then((answer) => {
        if (answer) {
          cached = answer;
          resolvedOnce = true;
        }
        return answer ?? null;
      })
      .catch(() => null)
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** The row for one product, or nothing when the server did not price it. */
export function priceRowFor(answer: PricingAnswer | null, product: string): PriceRow | undefined {
  return answer?.prices?.find((row) => row?.product === product);
}

/** One product's price as the learner reads it, or `null` when there is none. */
export function priceFor(answer: PricingAnswer | null, product: string): string | null {
  return priceLabel(priceRowFor(answer, product));
}

/**
 * The one number a headline may carry: the entry price, because that is the
 * offer's smallest commitment. `null` when the server priced nothing — the
 * caller must then show the offer with no amount rather than reach for another.
 */
export function headlinePrice(answer: PricingAnswer | null): string | null {
  return priceFor(answer, 'monthly');
}

/**
 * The price table for a screen, plus the two states every caller needs to tell
 * apart: "still loading" (show nothing, claim nothing) and "the server has
 * spoken" (render, or admit it did not send a price).
 */
export function usePricing(): {
  pricing: PricingAnswer | null;
  loaded: boolean;
  /** False when the build itself has no worker origin — never a retry problem. */
  configured: boolean;
  /** The headline amount, or `null` — never a fallback number. */
  headline: string | null;
  /** The region group the SERVER resolved, for instructions and analytics. */
  group: string | null;
  cell: number | null;
  /** Price for one product, or `null`. */
  priceFor: (product: string) => string | null;
  /** Asks the server again after a failed load. */
  retry: () => void;
} {
  const [pricing, setPricing] = useState<PricingAnswer | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    void loadPricing().then((answer) => {
      if (!alive) return;
      setPricing(answer);
      setLoaded(true);
    });
    return () => {
      alive = false;
    };
  }, [attempt]);

  const retry = useCallback(() => {
    setPricing(null);
    setLoaded(false);
    setAttempt((value) => value + 1);
  }, []);

  return {
    pricing,
    loaded,
    configured: priceSourceConfigured(),
    headline: headlinePrice(pricing),
    group: pricing?.group ?? null,
    cell: pricing?.cell ?? null,
    priceFor: (product: string) => priceFor(pricing, product),
    retry,
  };
}
