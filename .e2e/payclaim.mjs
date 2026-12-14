import { chromium } from '@playwright/test';

const prices = [
  { product: 'monthly', amountCents: 1499, currency: 'USD', group: 'special', futureCents: 2999, months: 1 },
  { product: 'quarterly', amountCents: 2999, currency: 'USD', group: 'special', futureCents: 5999, months: 3 },
  { product: 'halfyear', amountCents: 4999, currency: 'USD', group: 'special', futureCents: 9999, months: 6, recommended: true },
  { product: 'yearly', amountCents: 9999, currency: 'USD', group: 'special', futureCents: 19999, months: 12 },
];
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
  prices,
};

async function openCard(page) {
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
        store.put({
          ...(get.result || { id: 'current_user' }),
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
  await page.goto('http://127.0.0.1:4173/paywall', { waitUntil: 'networkidle' });
  await page.getByTestId('price-halfyear').waitFor();
  await page.getByRole('button', { name: /اختر هذه الباقة/ }).nth(2).click();
  await page.locator('input[inputmode="numeric"]').waitFor();
}

const browser = await chromium.launch();

// 1. A claim the server accepts.
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
let sent = null;
await page.route('**/payment/claims', (route) =>
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ claims: [] }) }),
);
await page.route('**/payment/claim', async (route) => {
  sent = route.request().postDataJSON();
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, id: 'claim-1', status: 'pending', plan: 'halfyear', months: 6, activationHours: 12 }),
  });
});
await openCard(page);
await page.locator('input[inputmode="numeric"]').fill('704182365');
await page.getByRole('button', { name: 'أرسل طلب التفعيل' }).click();
await page.waitForTimeout(1200);
const acceptedText = await page.locator('#paywall-panel').innerText();
await page.locator('#paywall-panel').screenshot({ path: '.e2e/paywall-claim-ok.png' });

// 2. A claim the server refuses because the session is gone.
const page2 = await browser.newPage({ viewport: { width: 390, height: 844 } });
await page2.route('**/payment/claims', (route) =>
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ claims: [] }) }),
);
await page2.route('**/payment/claim', (route) =>
  route.fulfill({
    status: 401,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'unauthenticated', code: 'UNAUTHENTICATED' }),
  }),
);
await openCard(page2);
await page2.locator('input[inputmode="numeric"]').fill('704182365');
await page2.getByRole('button', { name: 'أرسل طلب التفعيل' }).click();
await page2.waitForTimeout(1200);
const refusedText = await page2.locator('#paywall-panel').innerText();


// 3. A pending claim already on file: no second form.
const page3 = await browser.newPage({ viewport: { width: 390, height: 844 } });
await page3.route('**/payment/claims', (route) =>
  route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ claims: [{ id: 'c1', plan: 'halfyear', months: 6, status: 'pending', createdAt: Date.now() }] }),
  }),
);
await openCard(page3);
await page3.waitForTimeout(800);
const pendingText = await page3.locator('#paywall-panel').innerText();

console.log(
  JSON.stringify(
    {
      sentBody: sent,
      successShown: acceptedText.includes('وصل طلبك'),
      formHiddenAfterSuccess: (await page.locator('input[inputmode="numeric"]').count()) === 0,
      signInShown: refusedText.includes('سجّل الدخول'),
      formStillThere: (await page2.locator('input[inputmode="numeric"]').count()) === 1,
      pendingShown: pendingText.includes('قيد المراجعة'),
      pendingHidesForm: (await page3.locator('input[inputmode="numeric"]').count()) === 0,
    },
    null,
    2,
  ),
);

await browser.close();
