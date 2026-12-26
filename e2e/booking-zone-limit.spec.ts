import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// Backlog 330 a and b (both on in scripts/e2e-server.cjs): an online service on a page of its own, booked by a visitor in
// New York on a 320 px phone, and its daily limit in the service form.
const ids = { service: randomUUID(), location: randomUUID(), page: randomUUID() };
const slug = `zone-${ids.page.slice(0, 8)}`;
const name = `E2E Video call ${ids.page.slice(0, 4)}`;

async function db<T>(fn: (client: Awaited<ReturnType<typeof testDatabase>>) => Promise<T>): Promise<T> {
  const client = await testDatabase();
  try { return await fn(client); } finally { await client.end(); }
}
const noSideScroll = async (page: Page) => expect(await page.evaluate(() =>
  document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

test.beforeAll(() => db(async (client) => {
  const { accountA } = fixtures();
  const open = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [{ start: '10:00', end: '22:00' }]]));
  await client.query("INSERT INTO appointment_locations(id,account_id,name,timezone) VALUES($1,$2,'E2E Zone Office','Asia/Kolkata')", [ids.location, accountA]);
  await client.query(`INSERT INTO appointment_services(id,account_id,name,mode,duration_minutes,daily_limit) VALUES($1,$2,$3,'online',30,1)`,
    [ids.service, accountA, name]);
  await client.query('INSERT INTO appointment_offerings(account_id,service_id,location_id) VALUES($1,$2,$3)', [accountA, ids.service, ids.location]);
  await client.query('INSERT INTO appointment_hours(account_id,location_id,hours) VALUES($1,$2,$3)', [accountA, ids.location, JSON.stringify(open)]);
  await client.query("INSERT INTO booking_pages(id,account_id,slug,title,location_id) VALUES($1,$2,$3,'E2E video calls',$4)", [ids.page, accountA, slug, ids.location]);
  await client.query('INSERT INTO booking_page_services(account_id,page_id,service_id) VALUES($1,$2,$3)', [accountA, ids.page, ids.service]);
}));

test.afterAll(() => db(async (client) => {
  await client.query('DELETE FROM appointments WHERE service_id=$1', [ids.service]);
  await client.query('DELETE FROM booking_pages WHERE id=$1', [ids.page]);
  await client.query('DELETE FROM appointment_offerings WHERE service_id=$1', [ids.service]);
  await client.query('DELETE FROM appointment_hours WHERE location_id=$1', [ids.location]);
  await client.query('DELETE FROM appointment_services WHERE id=$1', [ids.service]);
  await client.query('DELETE FROM appointment_locations WHERE id=$1', [ids.location]);
}));

test.describe('a visitor in New York on a small phone', () => {
  test.use({ timezoneId: 'America/New_York', viewport: { width: 320, height: 640 } });

  test('picks in their own time, sees both times, and takes the only place of that day', async ({ page }) => {
    await page.goto(`/book/${slug}`);
    const zone = page.getByRole('radiogroup', { name: 'Time zone' });
    await expect(zone).toBeVisible();
    await expect(page.getByText(/^Times in E[DS]T/)).toBeVisible();
    const times = page.getByRole('listbox', { name: 'Choose a time' });
    await expect(times.getByRole('option').first()).toBeVisible();
    await times.getByRole('option').last().click();
    const picked = times.locator('[aria-selected="true"]');
    await expect(picked).toHaveCount(1);
    const mine = await picked.innerText();
    await noSideScroll(page);

    // The other clock shows the same moment; the choice is kept.
    await zone.getByText('Business time').click();
    await expect(page.getByText('Times in GMT+5:30')).toBeVisible();
    await expect(picked).toHaveCount(1);
    expect(await picked.innerText()).not.toBe(mine);
    await zone.getByText('My time').click();
    await expect(page.getByText(/^Times in E[DS]T/)).toBeVisible();
    await expect(picked).toHaveText(mine);

    await page.getByRole('button', { name: 'Continue' }).click();
    const when = page.getByTestId('booking-summary-when');
    await expect(when).toContainText(/E[DS]T/);
    await expect(when).toContainText(/Business time: .*GMT\+5:30/);
    await noSideScroll(page);
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByTestId('booking-hold-message')).toBeVisible();
    await noSideScroll(page);

    const [row] = await db(async (client) => (await client.query(
      'SELECT customer_timezone, timezone, local_date::text AS day FROM appointments WHERE service_id=$1', [ids.service])).rows);
    expect(row).toMatchObject({ customer_timezone: 'America/New_York', timezone: 'Asia/Kolkata' });
    const left = await page.request.get(`/api/public/booking/${slug}/slots?service=${ids.service}&location=${ids.location}&from=${row.day}&days=1`);
    expect((await left.json()).slots).toEqual([]);
  });
});

test.describe('a visitor in the zone of the business', () => {
  test.use({ timezoneId: 'Asia/Kolkata' });
  test('sees no second clock', async ({ page }) => {
    await page.goto(`/book/${slug}`);
    await expect(page.getByText('Times in GMT+5:30')).toBeVisible();
    await expect(page.getByText('Business time')).toHaveCount(0);
  });
});

test('an admin changes the daily limit of a service', async ({ page }) => {
  await login(page, fixtures().users.admin);
  await page.goto('/appointments?tab=services');
  await page.getByText(name).first().click();
  const field = page.getByLabel('Bookings per day at most');
  await expect(field).toHaveValue('1');
  await field.fill('4');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => db(async (client) => (await client.query('SELECT daily_limit FROM appointment_services WHERE id=$1', [ids.service])).rows[0].daily_limit)).toBe(4);
});
