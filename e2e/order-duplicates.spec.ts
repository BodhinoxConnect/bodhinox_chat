import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';

// "Possible duplicate" and the Shopify cancel on the order page, and the permission in Settings (B02 329). The switches are off in this
// environment, so the answers are given here; what the server decides is proven on PostgreSQL in order-cancel.integration.test.ts.

const ID = '33333333-3333-4333-8333-333333333333', EARLIER = '44444444-4444-4444-8444-444444444444';
const order = {
  id: ID, source: 'shopify', external_id: '1002', external_number: '#1002', status: 'confirmed', currency: 'INR', subtotal_minor: 50000, total_minor: 50000,
  payment_method: 'cod', cod_confirmation: null, item_count: 2, paid_at: null, refund_state: 'none', contact: null, conversation_id: null, tags: [],
  risk: { level: 'medium', reasons: ['order_burst'] }, extras: null, created_at: '2026-12-26T10:00:00Z', updated_at: '2026-12-26T10:00:00Z',
  read_only: true, external_status: 'pending', store_url: 'https://demo.myshopify.com/admin/orders/1002', catalog_id: null, whatsapp_config_id: null, note: null,
  customer_note: null, priced_at: null, discount_minor: 0, shipping_minor: 0, cod_fee_minor: 0, tax_minor: 0, tax_inclusive: null, coupon_code: null,
  shipping_address: null, reservation_expires_at: null, amount_paid_minor: 0, amount_refunded_minor: 0, dispatched_at: null, delivered_at: null,
  tracking_note: null, feedback_score: null, items: [{ id: 'i1', retailer_id: null, name: 'Neem soap', quantity: 2, unit_price_minor: 25000, currency: 'INR' }],
  possible_duplicate: { id: EARLIER, source: 'shopify', external_id: '1001', external_number: '#1001' },
};
const fits = async (page: Page) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scrolling').toBe(true);
  // No visible button or link text is wider than its box.
  expect(await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('main button, main a[href], [data-slot="confirm-dialog"] button')]
    .filter((el) => el.offsetParent && /Shopify|order #|Allow/i.test(el.innerText) && el.scrollWidth > el.clientWidth + 1).map((el) => el.innerText))).toEqual([]);
};

test('a possible duplicate names the other order and is cancelled in Shopify only after the dialog', async ({ page }) => {
  let state: 'available' | 'requested' = 'available';
  const sent: unknown[] = [];
  await page.route(`**/api/commerce/orders/${ID}**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/cancel-in-shopify')) {
      sent.push(route.request().postDataJSON());
      state = 'requested';
      return route.fulfill({ json: { outcome: 'requested' } });
    }
    if (path.endsWith('/events')) return route.fulfill({ json: { events: [], documents: [], messages: [] } });
    if (path.endsWith('/returns')) return route.fulfill({ json: { returns: [] } });
    return route.fulfill({ json: { order: { ...order, shopify_cancel: state } } });
  });
  await login(page, fixtures().users.admin);
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/commerce/orders/${ID}`);
    await expect(page.getByRole('link', { name: 'Open order #1001' })).toHaveAttribute('href', `/commerce/orders/${EARLIER}`);
    await expect(page.getByText('Possible duplicate', { exact: true })).toBeVisible();
    await fits(page);
    await page.getByRole('button', { name: 'Cancel in Shopify' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Cancel order #1002 in Shopify?' });
    // The risky choice never has the focus first, and the email is not ticked.
    await expect(dialog.getByRole('button', { name: 'Keep order' })).toBeFocused();
    await expect(dialog.getByRole('checkbox')).not.toBeChecked();
    await fits(page);
    if (width === 1440) await dialog.getByRole('button', { name: 'Keep order' }).click();
  }
  expect(sent).toEqual([]);
  const dialog = page.getByRole('alertdialog');
  await dialog.getByText('Shopify also emails the customer').click();
  await expect(dialog.getByRole('checkbox')).toBeChecked();
  await dialog.getByRole('button', { name: 'Cancel order' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'It changes here when Shopify confirms it.' }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel in Shopify' })).toHaveCount(0);
  expect(sent).toEqual([{ notify_customer: true }]);
  await fits(page);
});

test('the Shopify settings ask for the permission to cancel only when the admin wants it', async ({ page }) => {
  const asked: unknown[] = [];
  await page.route('**/api/integrations/shopify', (route) => route.fulfill({ json: { configured: true, rules: [], templates: [], fields: [], store: {
    shop_domain: 'demo.myshopify.com', scopes: 'read_orders', installed_at: '2026-12-26T10:00:00Z', uninstalled_at: null, marketing_opt_in_only: true, reconnect_required: false, cancel_allowed: false,
  } } }));
  await page.route('**/api/integrations/shopify/install', (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: { error: 'not_connected' } });
  });
  await login(page, fixtures().users.admin);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/settings?tab=integrations&app=shopify&shopify=cancel_not_allowed');
  const allow = page.getByRole('button', { name: 'Allow', exact: true });
  await expect(allow).toBeVisible();
  await fits(page);
  await allow.click();
  await expect.poll(() => asked).toEqual([{ shop: 'demo.myshopify.com', allow_cancel: true }]);
});
