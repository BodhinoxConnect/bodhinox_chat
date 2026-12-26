import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';

// A WhatsApp cart finished in Shopify on the order pages, and the setting (B02 340). The switch is off in this environment, so the answers are
// given here; what the server decides is proven on PostgreSQL in shopify-cart-link.integration.test.ts.

const ID = '33333333-3333-4333-8333-333333333340', STORE_ORDER = '44444444-4444-4444-8444-444444444440';
const LABEL = 'Finished in Shopify, order #1001-WEB-2026-12-26-LONG';
const order = {
  id: ID, source: 'whatsapp', external_id: null, external_number: null, status: 'new', currency: 'INR', subtotal_minor: 50000, total_minor: null,
  payment_method: 'online', cod_confirmation: null, item_count: 2, paid_at: null, refund_state: 'none', contact: null, conversation_id: null, tags: [],
  risk: { level: 'low', reasons: [] }, extras: null, created_at: '2026-12-26T10:00:00Z', updated_at: '2026-12-26T10:00:00Z',
  read_only: false, external_status: null, store_url: null, catalog_id: null, whatsapp_config_id: null, note: null,
  customer_note: null, priced_at: null, discount_minor: 0, shipping_minor: 0, cod_fee_minor: 0, tax_minor: 0, tax_inclusive: null, coupon_code: null,
  shipping_address: null, reservation_expires_at: null, amount_paid_minor: 0, amount_refunded_minor: 0, dispatched_at: null, delivered_at: null,
  tracking_note: null, feedback_score: null, items: [{ id: 'i1', retailer_id: 'SOAP', name: 'Neem soap', quantity: 2, unit_price_minor: 25000, currency: 'INR' }],
  finished_at: '2026-12-26T11:00:00Z', finished_order: { id: STORE_ORDER, ref: '#1001-WEB-2026-12-26-LONG' },
};
const fits = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scrolling').toBe(true);

test('a cart finished in Shopify names and opens the store order, and offers no step', async ({ page }) => {
  await page.route(`**/api/commerce/orders/${ID}**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/events')) return route.fulfill({ json: { events: [], documents: [], messages: [] } });
    if (path.endsWith('/returns')) return route.fulfill({ json: { returns: [] } });
    return route.fulfill({ json: { order } });
  });
  await login(page, fixtures().users.admin);
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/commerce/orders/${ID}`);
    const link = page.getByRole('link', { name: LABEL });
    await expect(link).toHaveAttribute('href', `/commerce/orders/${STORE_ORDER}`);
    const box = (await link.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await expect(page.getByRole('button', { name: 'Confirm order' })).toHaveCount(0);
    await fits(page);
  }
});

test('an admin chooses Shopify for WhatsApp carts on a phone', async ({ page }) => {
  const saved: Array<Record<string, unknown>> = [];
  const settings = {
    configured: true, currency: 'INR', prices_include_tax: true, default_tax_rate_bps: 1800, reservation_minutes: 30, checkout_enabled: false, low_stock_default: 5,
    legal_name: null, gstin: null, address: null, state_code: null, document_prefix: 'INV', storefront_title: 'Shop', return_window_days: 7, checkout_template_name: null,
    checkout_template_language: null, cod_enabled: false, cod_fee_minor: 0, abandoned_cart_delay_minutes: null, cod_confirm_enabled: false, review_requests_enabled: false,
    currency_locked: false, online_payment_ready: true, whatsapp_cart_checkout: 'bodhinox', shopify_connected: true,
  };
  await page.route('**/api/commerce/settings', (route) => {
    if (route.request().method() === 'PUT') {
      saved.push(route.request().postDataJSON());
      return route.fulfill({ json: { settings: { ...settings, whatsapp_cart_checkout: 'shopify' } } });
    }
    return route.fulfill({ json: { settings } });
  });
  await login(page, fixtures().users.admin);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/commerce/settings?section=checkout');
  const choice = page.getByLabel('Finish WhatsApp carts in');
  await expect(choice).toHaveText(/Bodhinox checkout/);
  await choice.click();
  await page.getByRole('option', { name: 'Shopify', exact: true }).click();
  await expect(page.getByText('Every product in the cart must come from your connected Shopify store')).toBeVisible();
  await fits(page);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => saved.map((s) => s.whatsapp_cart_checkout)).toEqual(['shopify']);
});
