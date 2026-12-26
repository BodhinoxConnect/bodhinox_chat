import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { deriveManageToken, manageTokenHash } from '../src/lib/appointments/tokens';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// Backlog 330 a and b (both on in scripts/e2e-server.cjs): an online service on a page of its own, booked by a visitor in
// New York on a 320 px phone, and its daily limit in the service form.
const ids = { service: randomUUID(), location: randomUUID(), page: randomUUID() };
/** A booking made while the location was in India; the location has since moved to Hawaii. */
const moved = { service: randomUUID(), location: randomUUID(), appointment: randomUUID() };
const slug = `zone-${ids.page.slice(0, 8)}`;
const name = `E2E Video call ${ids.page.slice(0, 4)}`;
const movedName = `E2E Moved call ${ids.page.slice(0, 4)}`;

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
  const allDay = JSON.stringify(Object.fromEntries(Object.keys(open).map((d) => [d, [{ start: '00:00', end: '24:00' }]])));
  await client.query("INSERT INTO appointment_locations(id,account_id,name,timezone) VALUES($1,$2,'E2E Moved Office','Pacific/Honolulu')", [moved.location, accountA]);
  await client.query("INSERT INTO appointment_services(id,account_id,name,mode,duration_minutes) VALUES($1,$2,$3,'online',30)", [moved.service, accountA, movedName]);
  await client.query('INSERT INTO appointment_offerings(account_id,service_id,location_id) VALUES($1,$2,$3)', [accountA, moved.service, moved.location]);
  await client.query('INSERT INTO appointment_hours(account_id,location_id,hours) VALUES($1,$2,$3)', [accountA, moved.location, allDay]);
  await client.query(`INSERT INTO appointments(id,account_id,contact_id,service_id,location_id,start_at,end_at,timezone,customer_timezone,status,source,
      confirmed_at,service_name,manage_token_hash)
    SELECT $1,$2,$3,$4,$5,s,s + interval '30 minutes','Asia/Kolkata','America/New_York','confirmed','staff',now(),$6,$7
    FROM (SELECT date_trunc('day', now()) + interval '3 days 15 hours' AS s) x`,
  [moved.appointment, accountA, fixtures().contact.id, moved.service, moved.location, movedName, manageTokenHash(deriveManageToken(moved.appointment, 1))]);
}));

test.afterAll(() => db(async (client) => {
  await client.query('DELETE FROM appointments WHERE service_id=ANY($1::uuid[])', [[ids.service, moved.service]]);
  await client.query('DELETE FROM booking_pages WHERE id=$1', [ids.page]);
  await client.query('DELETE FROM appointment_offerings WHERE service_id=ANY($1::uuid[])', [[ids.service, moved.service]]);
  await client.query('DELETE FROM appointment_hours WHERE location_id=ANY($1::uuid[])', [[ids.location, moved.location]]);
  await client.query('DELETE FROM appointment_services WHERE id=ANY($1::uuid[])', [[ids.service, moved.service]]);
  await client.query('DELETE FROM appointment_locations WHERE id=ANY($1::uuid[])', [[ids.location, moved.location]]);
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
    await page.keyboard.press('ArrowLeft');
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

  test('moves a booking in their own time, also after the location changed zone', async ({ page }) => {
    await page.goto(`/my-booking/${deriveManageToken(moved.appointment, 1)}`);
    const when = page.getByTestId('booking-when');
    await expect(when).toContainText(/E[DS]T/);
    await expect(when).toContainText(/Business time: .*GMT\+5:30/);
    await page.getByRole('button', { name: 'Change time' }).click();
    const times = page.getByRole('listbox', { name: 'Choose a time' });
    await expect(times.getByRole('option').first()).toBeVisible();
    // Midnight in New York is the evening before in Hawaii: only the days of the current zone cover it.
    await page.getByRole('button', { name: 'Later dates' }).click();
    const first = times.getByRole('option').first();
    await expect(first).toHaveText('12:00 AM');
    await first.click();
    await noSideScroll(page);
    // The business time is that of the location now.
    const zone = page.getByRole('radiogroup', { name: 'Time zone' });
    await zone.getByText('Business time').click();
    await expect(page.getByText('Times in HST')).toBeVisible();
    await expect(times.locator('[aria-selected="true"]')).toHaveText(/^[67]:00 PM$/);
    await zone.getByText('My time').click();
    await expect(times.locator('[aria-selected="true"]')).toHaveText('12:00 AM');
    await page.getByRole('button', { name: 'Move to this time' }).click();
    await expect(when).toContainText(/12:00 AM/);
    await expect(when).toContainText(/Business time: .*HST/);
    const [row] = await db(async (client) => (await client.query(`SELECT timezone, customer_timezone, version,
      to_char(start_at AT TIME ZONE 'America/New_York', 'HH24:MI') AS mine FROM appointments WHERE id=$1`, [moved.appointment])).rows);
    expect(row).toEqual({ timezone: 'Pacific/Honolulu', customer_timezone: 'America/New_York', version: 2, mine: '00:00' });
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
