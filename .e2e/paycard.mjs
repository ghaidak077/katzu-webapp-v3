import { chromium } from '@playwright/test';

const catalogue = {
  group: 'special',
  currency: 'USD',
  foundingCap: 1000,
  foundingEndsOn: '2027-01-31',
  refundDays: 7,
  refundPlanIds: ['quarterly', 'halfyear', 'yearly'],
  activationHours: 12,
  freeLessonsPerMonth: 3,
  unproven: true,
  pay: {
    shamCash: {
      method: 'sham_cash',
      walletId: 'dddbfc1ad52c631fb20482b9d4fc8d50',
      qrPath: '/assets/pay/sham-cash-qr.jpg',
      supportEmail: 'support@ghaidak.com',
      activationHours: 12,
      manual: true,
    },
  },
  prices: [
    { product: 'monthly', amountCents: 1499, currency: 'USD', group: 'special', futureCents: 2999, months: 1 },
    { product: 'quarterly', amountCents: 2999, currency: 'USD', group: 'special', futureCents: 5999, months: 3 },
    { product: 'halfyear', amountCents: 4999, currency: 'USD', group: 'special', futureCents: 9999, months: 6, recommended: true },
    { product: 'yearly', amountCents: 9999, currency: 'USD', group: 'special', futureCents: 19999, months: 12 },
  ],
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const failures = [];
page.on('pageerror', (error) => failures.push(`pageerror: ${error.message}`));
page.on('console', (message) => {
  if (message.type() === 'error') failures.push(`console: ${message.text()}`);
});

await page.route('**/pricing', (route) =>
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalogue) }),
);


await page.goto('http://127.0.0.1:4173/welcome', { waitUntil: 'networkidle' });
await page.evaluate(async () => {
  localStorage.setItem('katzu_onboarding_completed', 'true');
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('KatzuWebDB');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  if (!db.objectStoreNames.contains('users')) return;
  await new Promise((resolve, reject) => {
    const tx = db.transaction('users', 'readwrite');
    const store = tx.objectStore('users');
    const get = store.get('current_user');
    get.onsuccess = () => {
      const row = get.result || { id: 'current_user' };
      store.put({
        ...row,
        id: 'current_user',
        isLoggedIn: true,
        email: 'buyer@test.dev',
        sessionToken: 'sess_visual_only',
        updatedAt: Date.now(),
      });
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
});
await page.waitForTimeout(800);

await page.goto('http://127.0.0.1:4173/paywall', { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
const url = page.url();
const cards = await page.getByTestId('price-halfyear').count();
if (cards) {
  await page.getByRole('button', { name: /اختر هذه الباقة/ }).nth(2).click();
  await page.waitForTimeout(1200);
}
const qr = await page.locator('img[alt="رمز شام كاش للدفع"]').count();
const txn = await page.locator('input[inputmode="numeric"]').count();
const wallet = await page.getByText('dddbfc1ad52c631fb20482b9d4fc8d50').count();
const holder = await page.getByText('بيانة').count();
const bodyText = await page.locator('body').innerText();
await page.locator('#paywall-panel').screenshot({ path: '.e2e/paywall-card.png' });
console.log(
  JSON.stringify(
    {
      url,
      cards,
      qr,
      txn,
      wallet,
      holder,
      hasAmount: bodyText.includes('المبلغ'),
      hasClaim: bodyText.includes('رقم العملية'),
      failures: failures.slice(0, 5),
    },
    null,
    2,
  ),
);
await browser.close();
