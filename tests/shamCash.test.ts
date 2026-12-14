import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import pricingConfig from '../pricing.config.json';
import { catalogueFor } from '../cloudflare-pricing';
import { shamCashProofMailto, shamCashQrUrl } from '../src/lib/offers/shamCash';

/**
 * The manual Sham Cash route: one wallet, published by the server, with a QR the
 * repository actually ships and a proof email a person can act on.
 */
describe('the manual Sham Cash route', () => {
  it('serves the wallet from the config, to both regions', () => {
    for (const group of ['standard', 'special']) {
      const pay = catalogueFor({ group }).pay.shamCash;
      expect(pay, group).not.toBeNull();
      expect(pay!.walletId).toBe(pricingConfig.shamCash.walletId);
      // The holder's name is the owner's private detail; the card shows none.
      expect(pay as unknown as Record<string, unknown>).not.toHaveProperty('holderAr');
      expect(pay!.supportEmail).toBe(pricingConfig.shamCash.supportEmail);
      // Nothing here may promise an instant start: a person checks the transfer.
      expect(pay!.manual).toBe(true);
      expect(pay!.activationHours).toBe(pricingConfig.activationHours);
    }
  });

  it('ships the QR image the config points at', () => {
    expect(existsSync(`website${pricingConfig.shamCash.qrPath}`)).toBe(true);
  });

  it('shows the QR from the site origin, so both surfaces use one image', () => {
    expect(shamCashQrUrl({ qrPath: '/assets/pay/sham-cash-qr.jpg' })).toBe(
      'https://website.katzuai.com/assets/pay/sham-cash-qr.jpg',
    );
    expect(shamCashQrUrl({ qrPath: 'https://example.test/qr.png' })).toBe(
      'https://example.test/qr.png',
    );
    expect(shamCashQrUrl({ qrPath: '' })).toBe('');
  });

  it('pre-fills the proof email with the plan, the amount and the buyer', () => {
    const href = shamCashProofMailto({
      email: 'support@ghaidak.com',
      planName: '6 أشهر',
      amount: '$49.99',
    });
    const text = decodeURIComponent(href);
    expect(href.startsWith('mailto:support@ghaidak.com?')).toBe(true);
    expect(text).toContain('6 أشهر');
    expect(text).toContain('$49.99');
    expect(text).toContain('اسم المُحوِّل على شام كاش');
  });
});
