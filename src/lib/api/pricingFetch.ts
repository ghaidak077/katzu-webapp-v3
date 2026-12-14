/**
 * `GET /pricing`, on its own.
 *
 * Kept beside the client rather than inside it because the client had reached
 * its line budget and this is one self-contained request: it takes the origin and
 * the credential as arguments, so it has no dependency on the class and cannot
 * form an import cycle with it.
 *
 * `null` means the call failed, which every caller renders as \"no price\" rather
 * than as a number the app made up.
 */

export interface PricingTable {
  prices: Array<{ product: string; amountCents: number; currency: string; group: string; cell: number | null }>;
  group: string;
  currency?: string;
  unproven?: boolean;
  experimentEnabled?: boolean;
  /** The manual payment route, when the owner has one switched on. */
  pay?: {
    shamCash?: {
      method: string;
      walletId: string;
      qrPath: string;
      supportEmail: string;
      activationHours: number;
      manual: boolean;
    } | null;
  };
}

export async function fetchPricingTable(opts: {
  baseUrl: string;
  token: string;
}): Promise<PricingTable | null> {
  if (!opts.baseUrl) return null;
  try {
    const res = await fetch(`${opts.baseUrl}/pricing`, {
      method: 'GET',
      headers: opts.token ? { Authorization: 'Bearer ' + opts.token } : {},
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data?.prices)) return null;
    return data as PricingTable;
  } catch (e) {
    console.warn('Pricing fetch failed:', e);
    return null;
  }
}
