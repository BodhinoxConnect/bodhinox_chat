// The one page the phone app opens in the browser (/m/handoff/<code>). It must never have a menu, a link to another page
// or a word about plans, prices or billing. The button's tests need E2E_META_ADS=true (scripts/e2e-server.cjs).
import { createHash, randomBytes } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { withDb } from './journeys';

const BILLING = /\b(plans?|pric\w*|billing|upgrade|subscri\w*|pay\w*|buy|purchase|trial|invoice\w*)\b/i;
const digest = (code: string) => createHash('sha256').update(code).digest('hex');

/** An address as the app gets it, for the admin of workspace A. */
async function handoff(purpose = 'meta_ads', provider: string | null = null): Promise<string> {
  const { accountA, users } = fixtures();
  const code = randomBytes(32).toString('base64url');
  await withDb(async (db) => {
    const session = await db.query(`INSERT INTO auth_sessions(user_id,account_id,csrf_hash,expires_at,mfa_verified_at) VALUES($1,$2,$3,now()+interval '1 hour',now()) RETURNING id`,
      [users.admin.id, accountA, digest(code)]);
    await db.query(`INSERT INTO mobile_handoffs(account_id,user_id,session_id,purpose,provider,code_hash,expires_at) VALUES($1,$2,$3,$5,$6,$4,now()+interval '5 minutes')`,
      [accountA, users.admin.id, session.rows[0].id, digest(code), purpose, provider]);
  });
  return code;
}
const used = (code: string) => withDb(async (db) =>
  (await db.query('SELECT used_at FROM mobile_handoffs WHERE code_hash=$1', [digest(code)])).rows[0].used_at as Date | null);

/** Our page's buttons; next dev adds its own badge outside <main>. */
const buttons = (page: Page) => page.locator('main').getByRole('button');

async function expectBare(page: Page) {
  await expect(page.locator('a, [role="link"], nav, header, aside, [role="menu"], [role="navigation"]')).toHaveCount(0);
  expect(await page.locator('body').innerText()).not.toMatch(BILLING);
}

test('an unknown address says the link has ended, on a bare page with a strict policy', async ({ page }) => {
  // Also for someone signed in to the website: no menu appears.
  await login(page, fixtures().users.owner);
  const response = await page.goto(`/m/handoff/${randomBytes(32).toString('base64url')}`);
  await expect(page.getByRole('heading', { name: 'This link has ended.' })).toBeVisible();
  await expect(buttons(page)).toHaveCount(0);
  await expectBare(page);
  const headers = response!.headers();
  expect(headers['referrer-policy']).toBe('no-referrer');
  expect(headers['cache-control']).toContain('no-store');
  expect(headers['content-security-policy']).toMatch(/script-src 'self' 'nonce-[^']+' https:\/\/connect\.facebook\.net/);
  // The page's source does not carry the app's whole text catalogue either.
  expect(await response!.text()).not.toMatch(/upgrade|billing/i);
});

test.describe('with Meta configured', () => {
  test.skip(process.env.E2E_META_ADS !== 'true', 'needs E2E_META_ADS=true');

  test('one button connects the ads; the code is spent by the press, not by opening the page', async ({ page }) => {
    const blocked: string[] = [];
    page.on('console', (message) => { if (/Content Security Policy/i.test(message.text()) && !/report-only/i.test(message.text())) blocked.push(message.text()); });
    // Meta's script, as a stub: the first window is closed by the person, the second one signs in.
    await page.route('https://connect.facebook.net/**', (route) => route.fulfill({ contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body: `
      window.fbLogins = [];
      window.FB = { init() {}, login(done, options) { window.fbLogins.push(options); done({ authResponse: window.fbLogins.length > 1 ? { accessToken: 'stub-token' } : null }); } };
      window.fbAsyncInit && window.fbAsyncInit();` }));
    const finishes: { body: unknown; csrf: string | undefined }[] = [];
    await page.route('**/api/mobile/handoff/complete', async (route) => {
      const body = route.request().postDataJSON() as { step: string };
      if (body.step === 'start') return route.continue();
      // The real step would call Meta.
      finishes.push({ body, csrf: route.request().headers()['x-csrf-token'] });
      return route.fulfill({ json: { ok: true } });
    });

    const code = await handoff();
    await page.goto(`/m/handoff/${code}`);
    await expect(page.getByRole('heading', { name: 'Connect Facebook ads' })).toBeVisible();
    await expect(buttons(page)).toHaveCount(1);
    await expectBare(page);
    // Who asked is shown masked; the full address is neither in the page nor in its data.
    const { email } = fixtures().users.admin;
    await expect(page.getByText(`Requested by ${email[0]}***${email.slice(email.lastIndexOf('@'))}`)).toBeVisible();
    await expect(page.getByText('Continue only if you opened this page yourself from the app.')).toBeVisible();
    expect(await page.content()).not.toContain(email);
    expect(await used(code)).toBeNull();

    const button = page.getByRole('button', { name: 'Continue with Facebook' });
    await button.click();
    await expect(page.getByText('The Facebook sign-in was not finished. Try again.')).toBeVisible();
    expect(await used(code)).not.toBeNull();
    await expectBare(page);

    // A reload in the middle keeps this browser's page; another browser sees an ended link.
    await page.reload();
    await expect(button).toBeVisible();
    const other = await page.context().browser()!.newContext();
    const elsewhere = await other.newPage();
    await elsewhere.goto(page.url());
    await expect(elsewhere.getByRole('heading', { name: 'This link has ended.' })).toBeVisible();
    await other.close();

    await button.click();
    await expect(page.getByText('The Facebook sign-in was not finished. Try again.')).toBeVisible();
    await button.click();
    await expect(page.getByText('Done. Close this page and go back to the app.')).toBeVisible();
    await expect(buttons(page)).toHaveCount(0);
    await expectBare(page);
    expect(finishes).toHaveLength(1);
    expect(finishes[0].body).toEqual({ step: 'finish', purpose: 'meta_ads', accessToken: 'stub-token' });
    expect(finishes[0].csrf).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(blocked).toEqual([]);
  });

  test('connects a WhatsApp number: asks for its own PIN when Meta refuses, and shows a PIN the server set', async ({ page }) => {
    // Meta's script, as a stub: the window sends the picked number to the page, then gives the code.
    await page.route('https://connect.facebook.net/**', (route) => route.fulfill({ contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body: `
      window.FB = { init() {}, login(done, options) {
        window.fbOptions = options;
        window.dispatchEvent(new MessageEvent('message', { origin: 'https://www.facebook.com',
          data: JSON.stringify({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH', data: { waba_id: '555', phone_number_id: '777' } }) }));
        done({ authResponse: { code: 'stub-code' } });
      } };
      window.fbAsyncInit && window.fbAsyncInit();` }));
    const finishes: unknown[] = [];
    const answers = [
      { status: 400, json: { error: 'text', code: 'pinMismatch', step: 'register', config_id: 'row' } },
      { status: 402, json: { error: 'not_available' } },
      { status: 200, json: { ok: true, pin: '012345' } },
    ];
    await page.route('**/api/mobile/handoff/complete', async (route) => {
      const body = route.request().postDataJSON() as { step: string };
      if (body.step === 'start') return route.continue();
      // The real step would call Meta.
      finishes.push(body);
      return route.fulfill(answers.shift()!);
    });

    await page.goto(`/m/handoff/${await handoff('whatsapp_signup')}`);
    await expect(page.getByRole('heading', { name: 'Connect a WhatsApp number' })).toBeVisible();
    await expect(buttons(page)).toHaveCount(1);
    await expectBare(page);
    await page.getByRole('button', { name: 'Continue with Facebook' }).click();

    await expect(page.getByText('This number already has its own two-step PIN. Enter that PIN to finish.')).toBeVisible();
    const retry = page.getByRole('button', { name: 'Finish connecting' });
    await expect(retry).toBeDisabled();
    const box = page.getByLabel('Two-step PIN of the number');
    await box.fill('246810');
    await retry.click();
    // The workspace is full: plain text, nothing to press or buy.
    await expect(page.getByText('This workspace cannot have more WhatsApp numbers. Close this page and go back to the app.')).toBeVisible();
    await expectBare(page);
    await box.fill('246810');
    await retry.click();
    await expect(page.getByText('Done. Close this page and go back to the app.')).toBeVisible();
    await expect(page.getByText('012345', { exact: true })).toBeVisible();
    await expect(buttons(page)).toHaveCount(0);
    await expectBare(page);
    const finish = { step: 'finish', purpose: 'whatsapp_signup' };
    expect(finishes).toEqual([{ ...finish, code: 'stub-code', waba_id: '555', phone_number_id: '777' },
      { ...finish, config_id: 'row', pin: '246810' }, { ...finish, config_id: 'row', pin: '246810' }]);
    expect(await page.evaluate(() => (window as unknown as { fbOptions: { config_id: string } }).fbOptions.config_id)).toBe('100000000000004');
  });

  test('goes to the store\'s sign-in, and its answer ends on a bare page, also beside a website sign-in', async ({ page }) => {
    // The website's own sign-in in the same browser belongs to somebody else and plays no part.
    await login(page, fixtures().users.owner);
    await page.route('https://e2e-store.myshopify.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<p>The store</p>' }));
    const code = await handoff('integration', 'shopify');
    await page.goto(`/m/handoff/${code}`);
    await expect(page.getByRole('heading', { name: 'Connect Shopify' })).toBeVisible();
    await expect(buttons(page)).toHaveCount(1);
    await expectBare(page);
    const button = page.getByRole('button', { name: 'Continue to Shopify' }), box = page.getByLabel('Address of your store');
    await expect(button).toBeDisabled();
    await box.fill('https://elsewhere.test');
    await button.click();
    await expect(page.getByText('Enter the myshopify.com address of your store.')).toBeVisible();
    await box.fill('e2e-store');
    await button.click();
    await expect(page.getByText('The store')).toBeVisible();
    const state = new URL(page.url()).searchParams.get('state')!;

    // The browser sends the hand-off's cookie to the callback. Without the store's signature nothing is connected.
    await page.goto(`/api/integrations/shopify/callback?state=${state}&shop=e2e-store.myshopify.com&code=x`);
    expect(new URL(page.url()).pathname).toBe('/m/handoff/done');
    await expect(page.getByText('It could not be connected. Go back to the app and press Connect again.')).toBeVisible();
    await expect(buttons(page)).toHaveCount(0);
    await expectBare(page);
    await page.goto(`/m/handoff/${code}`);
    await expect(page.getByRole('heading', { name: 'This link has ended.' })).toBeVisible();
  });
});
