import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { confirmInApp, pickOption, pickTomorrow } from './ui';

// v3.3-d, v3.3-e: Instagram > Posts in a real browser. The local server keeps Instagram and posting off, so the routes are played by
// Playwright and nothing reaches Instagram.
const ACCOUNT = { id: '11111111-1111-4111-8111-111111111111', igUserId: '17841400000000001', username: 'e2e_shop', name: null, status: 'active', scopes: [],
  missingScopes: { dm: [], comments: [] }, connectedAt: '2026-12-05T08:00:00.000Z', disconnectedAt: null, connectionKind: 'unified', publishAllowed: true };
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
type Post = Record<string, unknown> & { id: string; status: string; version: number };
const post = (extra: Partial<Post>): Post => ({
  id: '22222222-2222-4222-8222-222222222222', instagramAccountId: ACCOUNT.id, accountUsername: ACCOUNT.username, kind: 'picture', caption: 'First post', shareToFeed: true,
  status: 'draft', version: 1, scheduledAt: null, publishedAt: null, permalink: null, reasonCode: null, createdBy: null,
  createdAt: '2026-12-30T08:00:00.000Z', updatedAt: '2026-12-30T08:00:00.000Z', files: [], autoDm: null, firstComment: null, ...extra,
});
const FLOW = { id: '55555555-5555-4555-8555-555555555555', name: 'Send the price list', code: 'bxk7m2' };
/** A day of next month in the test workspace's zone (India), and 10:00 in the morning there. */
const nextMonth = (day: number) => {
  const [year, month] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date()).split('-').map(Number);
  return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
};
const tenOn = (day: number) => `${nextMonth(day)}T04:30:00.000Z`;

/** Instagram on, and the posts API with these posts; gives back every write. */
async function standIn(page: Page, posts: Post[], { publishingEnabled = true, publishAllowed = true, changedMeanwhile = false } = {}) {
  const writes: { method: string; path: string; body: Record<string, unknown> | null }[] = [];
  await page.route('**/api/account/channels', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    body.enabled = Array.from(new Set([...(body.enabled ?? []), 'instagram']));
    body.channels.instagram = { ...body.channels.instagram, available: true, unavailableReason: null, enabled: true, state: 'live', connection: 'live' };
    await route.fulfill({ response, json: body });
  });
  await page.route('**/api/instagram/status', (route) => route.fulfill({ json: { enabled: true, appId: '1', humanAgentEnabled: false,
    accounts: [{ ...ACCOUNT, publishAllowed }], ...(publishingEnabled ? { publishingEnabled: true } : {}) } }));
  await page.route(/\/api\/instagram\/posts(\/|\?|$)/, async (route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const path = pathname.replace('/api/instagram/posts', '');
    if (path === '/automations') return route.fulfill({ json: { automations: [{ flowId: FLOW.id, name: FLOW.name, code: FLOW.code, live: false, postId: null }] } });
    if (path.startsWith('/media')) {
      return request.method() === 'GET' ? route.fulfill({ contentType: 'image/png', body: PIXEL })
        : route.fulfill({ status: 201, json: { media: { id: '33333333-3333-4333-8333-333333333333', mediaKind: 'picture', contentType: 'image/jpeg', byteSize: 70, width: 1080, height: 1080 } } });
    }
    if (request.method() === 'GET') {
      const one = posts.find((p) => path === `/${p.id}`);
      const [from, to] = [searchParams.get('from'), searchParams.get('to')];
      const shown = posts.filter((p) => { const at = String(p.publishedAt ?? p.scheduledAt ?? ''); return !from || !to || (!!at && at >= from && at < to); });
      return path ? route.fulfill(one ? { json: { post: one } } : { status: 404, json: { error: 'not_found', message: 'x' } })
        : route.fulfill({ json: { posts: shown, total: shown.length, page: 0, pageSize: from ? 100 : 25, publishingEnabled } });
    }
    const body = JSON.parse(request.postData() ?? '{}') as Record<string, unknown>;
    writes.push({ method: request.method(), path, body });
    if (!path) {
      posts.unshift(post({ id: `44444444-4444-4444-8444-44444444444${posts.length}`, caption: body.caption, status: body.mode === 'draft' ? 'draft' : 'scheduled', scheduledAt: body.scheduled_at ?? null }));
      return route.fulfill({ status: 201, json: { post: posts[0] } });
    }
    const one = posts.find((p) => path.startsWith(`/${p.id}`))!;
    one.version += 1;
    if (changedMeanwhile) { one.caption = 'Changed by Asha'; return route.fulfill({ status: 409, json: { error: 'version_changed', post: one } }); }
    if (body.scheduled_at) one.scheduledAt = body.scheduled_at;
    one.status = path.endsWith('/resolve') ? { published: 'published', try_again: 'scheduled', drop: 'cancelled' }[String(body.outcome)]! : body.status === 'cancelled' ? 'cancelled' : one.status;
    return route.fulfill({ json: { post: one } });
  });
  return writes;
}

const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);

test.describe('Instagram posts', () => {
  test('an admin finds the page, uploads a picture and schedules it', async ({ page }) => {
    const writes = await standIn(page, []);
    await login(page, fixtures().users.admin);
    await page.goto('/automation');
    await page.getByTestId('section-tabs').getByRole('button', { name: 'More' }).filter({ visible: true }).click();
    await page.getByRole('menuitem', { name: /^Posts/ }).click();
    await expect(page.getByRole('heading', { name: 'Posts', level: 1 })).toBeVisible();
    await expect(page.getByText('No posts yet')).toBeVisible();

    await page.getByRole('button', { name: 'New post' }).click();
    const sheet = page.getByTestId('post-sheet');
    await sheet.getByTestId('post-file-input').setInputFiles({ name: 'cup.png', mimeType: 'image/png', buffer: PIXEL });
    await sheet.getByLabel('Alt text for cup.png').fill('A red cup');
    await sheet.getByLabel('Caption').fill('New cups #sale');
    await expect(sheet.getByText('1 of 30 hashtags')).toBeVisible();
    await sheet.getByRole('radio', { name: 'Later' }).click();
    await pickTomorrow(page, 'Date and time');
    await sheet.getByRole('button', { name: 'Schedule', exact: true }).click();
    await expect(sheet).toHaveCount(0);
    // The row, not the text: the form fades out for a moment with the same caption in it.
    await expect(page.getByRole('button', { name: /^New cups #sale Scheduled/ })).toBeVisible();
    expect(writes).toHaveLength(1);
    expect(writes[0].body).toMatchObject({ instagram_account_id: ACCOUNT.id, kind: 'picture', caption: 'New cups #sale', mode: 'schedule',
      files: [{ id: '33333333-3333-4333-8333-333333333333', alt_text: 'A red cup' }] });
  });

  test('publishing now asks once, and closing with text asks first', async ({ page }) => {
    const writes = await standIn(page, []);
    await login(page, fixtures().users.admin);
    await page.goto('/instagram/posts');
    await page.getByRole('button', { name: 'New post' }).click();
    const sheet = page.getByTestId('post-sheet');
    await sheet.getByTestId('post-file-input').setInputFiles({ name: 'cup.png', mimeType: 'image/png', buffer: PIXEL });
    await sheet.getByLabel('Caption').fill('Now');
    await page.keyboard.press('Escape');
    await confirmInApp(page, 'Cancel');
    await expect(sheet.getByLabel('Caption')).toHaveValue('Now');
    await sheet.getByRole('button', { name: 'Publish now' }).click();
    expect(writes).toHaveLength(0);
    await confirmInApp(page, 'Publish now');
    await expect(sheet).toHaveCount(0);
    expect(writes.map((w) => w.body?.mode)).toEqual(['now']);
  });

  test('a post that needs a look opens from its address and is settled', async ({ page }) => {
    const unclear = post({ status: 'needs_look', reasonCode: 'outcome_unknown' });
    const writes = await standIn(page, [unclear]);
    await login(page, fixtures().users.admin);
    await page.goto(`/instagram/posts?post=${unclear.id}`);
    const details = page.getByTestId('post-details');
    await expect(details.getByText('Look on Instagram first')).toBeVisible();
    await details.getByRole('button', { name: 'It is on Instagram' }).click();
    await expect(details.getByText('Published', { exact: true })).toBeVisible();
    expect(writes).toEqual([{ method: 'POST', path: `/${unclear.id}/resolve`, body: { outcome: 'published' } }]);
  });

  test('an account without the permission shows the way to Settings', async ({ page }) => {
    await standIn(page, [], { publishAllowed: false });
    await login(page, fixtures().users.admin);
    await page.goto('/instagram/posts');
    await page.getByRole('button', { name: 'New post' }).click();
    await expect(page.getByText('Reconnect to allow posting')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Publish now' })).toHaveCount(0);
  });

  test('with posting off a waiting post can still be cancelled', async ({ page }) => {
    const writes = await standIn(page, [post({ status: 'scheduled', scheduledAt: '2027-01-20T08:00:00.000Z' })], { publishingEnabled: false });
    await login(page, fixtures().users.admin);
    await page.goto('/instagram/posts');
    await expect(page.getByText('Posting is off')).toBeVisible();
    await expect(page.getByRole('button', { name: 'New post' })).toHaveCount(0);
    await page.getByText('First post').click();
    await page.getByTestId('post-details').getByRole('button', { name: 'Cancel post' }).click();
    await confirmInApp(page, 'Cancel post');
    await expect(page.getByTestId('post-details').getByText('Cancelled', { exact: true })).toBeVisible();
    expect(writes.map((w) => w.body)).toEqual([{ version: 1, status: 'cancelled' }]);
  });

  test('an agent only reads, and the page fits a 375 px phone', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await standIn(page, [post({ status: 'scheduled', scheduledAt: '2027-01-20T08:00:00.000Z', caption: `${'long'.repeat(60)}` })]);
    await login(page, fixtures().users.agent);
    await page.goto('/instagram/posts');
    await expect(page.getByText('Only admins can create and change posts.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'New post' })).toHaveCount(0);
    await noSideScroll(page);
    await page.getByText(/^longlong/).click();
    await expect(page.getByTestId('post-details').getByText('Scheduled for')).toBeVisible();
    await expect(page.getByTestId('post-details').getByRole('button', { name: 'Cancel post' })).toHaveCount(0);
    await noSideScroll(page);
  });

  test('the form fits a 375 px phone', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await standIn(page, []);
    await login(page, fixtures().users.admin);
    await page.goto('/instagram/posts');
    await page.getByRole('button', { name: 'New post' }).click();
    const sheet = page.getByTestId('post-sheet');
    for (const kind of ['Carousel', 'Reel', 'Story', 'Picture']) {
      await sheet.getByRole('radio', { name: kind }).click();
      const body = sheet.locator('.overflow-y-auto').first();
      expect(await body.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), kind).toBe(true);
    }
    await noSideScroll(page);
  });

  /** The calendar, on next month. */
  async function openCalendar(page: Page) {
    await page.goto('/instagram/posts');
    await page.getByRole('radio', { name: 'Calendar' }).click();
    await page.getByRole('button', { name: 'Next month' }).click();
    const calendar = page.getByTestId('post-calendar');
    return { calendar, day: (n: number) => calendar.locator(`[data-day="${nextMonth(n)}"]`) };
  }

  test('the calendar moves a post by drag and from the keyboard, at the same time of day', async ({ page }) => {
    const writes = await standIn(page, [post({ status: 'scheduled', scheduledAt: tenOn(10) })]);
    await login(page, fixtures().users.admin);
    const { calendar, day } = await openCalendar(page);
    const chip = day(10).getByRole('button', { name: /First post/ }).first();
    await expect(chip).toBeVisible();
    const from = (await chip.boundingBox())!, to = (await day(12).boundingBox())!;
    await page.mouse.move(from.x + 20, from.y + 10);
    await page.mouse.down();
    await page.mouse.move(from.x + 40, from.y + 20, { steps: 4 });
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
    await page.mouse.up();
    await expect(day(12).getByText('First post')).toBeVisible();
    // The post is on its new day before the answer comes.
    await expect(page.getByText(/^Moved to /)).toBeVisible();
    expect(writes).toEqual([{ method: 'PATCH', path: '/22222222-2222-4222-8222-222222222222', body: { version: 1, scheduled_at: tenOn(12) } }]);
    await expect(page.getByTestId('post-details')).toHaveCount(0); // a drag is not a click

    await day(12).getByRole('button', { name: 'Move to another day: First post' }).focus();
    await page.keyboard.press('Enter');
    const window = page.getByTestId('move-post');
    await window.getByRole('button', { name: /^Date and time/ }).press('Enter');
    await expect(page.locator(`[data-iso="${nextMonth(12)}"]`)).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator(`[data-iso="${nextMonth(13)}"]`)).toBeFocused(); // the focus moves one frame later
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    await window.getByRole('button', { name: 'Move', exact: true }).press('Enter');
    await expect(day(13).getByText('First post')).toBeVisible();
    await expect.poll(() => writes[1]?.body).toEqual({ version: 2, scheduled_at: tenOn(13) });
    await calendar.getByRole('button', { name: 'Today' }).click();
    await expect(calendar.locator('td[aria-current=date]')).toBeVisible();
  });

  test('a move that comes too late shows the newest version', async ({ page }) => {
    await standIn(page, [post({ status: 'scheduled', scheduledAt: tenOn(10) })], { changedMeanwhile: true });
    await login(page, fixtures().users.admin);
    const { calendar, day } = await openCalendar(page);
    await day(10).getByRole('button', { name: /^Move to another day/ }).press('Enter');
    await page.getByTestId('move-post').getByRole('button', { name: 'Move', exact: true }).click();
    await expect(calendar.getByText('Somebody changed this post. This is the newest version.')).toBeVisible();
    await expect(day(10).getByText('Changed by Asha')).toBeVisible();
    await calendar.getByRole('button', { name: 'Show the post' }).click();
    await expect(page.getByTestId('post-details')).toBeVisible();
  });

  test('on a 390 px phone the calendar is a list of days, and a post is moved from its button', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const writes = await standIn(page, [post({ status: 'scheduled', scheduledAt: tenOn(10), caption: 'long'.repeat(60) })]);
    await login(page, fixtures().users.admin);
    const { calendar, day } = await openCalendar(page);
    await expect(calendar.locator('table')).toHaveCount(0);
    await expect(calendar.locator('[data-day]')).toHaveCount(1);
    await noSideScroll(page);
    await day(10).getByRole('button', { name: /^Move to another day/ }).click();
    const window = page.getByTestId('move-post');
    await window.getByRole('button', { name: /^Date and time/ }).click();
    await page.locator(`[data-iso="${nextMonth(11)}"]`).click();
    await page.keyboard.press('Escape');
    await noSideScroll(page);
    await window.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(day(11)).toBeVisible();
    await expect.poll(() => writes[0]?.body).toEqual({ version: 1, scheduled_at: tenOn(11) });
  });

  test('with posting off the calendar only shows', async ({ page }) => {
    await standIn(page, [post({ status: 'scheduled', scheduledAt: tenOn(10) })], { publishingEnabled: false });
    await login(page, fixtures().users.admin);
    const off = await openCalendar(page);
    await expect(page.getByText('Posting is off')).toBeVisible();
    await expect(off.day(10).getByText('First post')).toBeVisible();
    await expect(page.getByRole('button', { name: /^Move to another day/ })).toHaveCount(0);
  });

  test('a post gets an auto DM and a first comment, and shows what became of them', async ({ page }) => {
    const posts = [post({ status: 'draft' })];
    const writes = await standIn(page, posts);
    await login(page, fixtures().users.admin);
    await page.goto('/instagram/posts');
    await page.getByRole('button', { name: /^First post/ }).click();
    await page.getByTestId('post-details').getByRole('button', { name: 'Edit' }).click();
    const sheet = page.getByTestId('post-sheet');
    await pickOption(page, sheet.getByLabel('Auto DM'), FLOW.name);
    await expect(sheet.getByText('The auto DM is off')).toBeVisible();
    await sheet.getByLabel('First comment').fill('The price list is in your DMs');
    await expect(sheet.getByText('29 of 2200 characters')).toBeVisible();
    // A story has neither.
    await sheet.getByRole('radio', { name: 'Story' }).click();
    await expect(sheet.getByTestId('auto-dm')).toHaveCount(0);
    await expect(sheet.getByLabel('First comment')).toHaveCount(0);
    await sheet.getByRole('radio', { name: 'Picture' }).click();
    await sheet.getByRole('button', { name: 'Save as draft' }).click();
    await expect(sheet).toHaveCount(0);
    expect(writes[0].body).toMatchObject({ auto_dm: { flow_id: FLOW.id, code: FLOW.code }, first_comment: 'The price list is in your DMs' });

    Object.assign(posts[0], { status: 'published', publishedAt: '2026-12-30T08:00:00.000Z', autoDm: { flowId: FLOW.id, flowName: FLOW.name, code: FLOW.code, live: true, linked: true },
      firstComment: { text: 'The price list is in your DMs', status: 'unknown', reasonCode: null } });
    await page.goto(`/instagram/posts?post=${posts[0].id}`);
    const details = page.getByTestId('post-details');
    await expect(details.getByText('Answers comments on this post')).toBeVisible();
    await expect(details.getByRole('link', { name: 'Open the automation' })).toHaveAttribute('href', new RegExp(FLOW.id));
    await expect(details.getByText(/It is not sent again/)).toBeVisible();
    await expect(details.getByRole('link', { name: 'Open the list to check' })).toBeVisible();
  });

  test('an auto DM is made from the post and taken with it', async ({ page }) => {
    const writes = await standIn(page, []);
    const made: Record<string, unknown>[] = [];
    await page.route('**/api/instagram/wizards', (route) => {
      made.push(JSON.parse(route.request().postData() ?? '{}'));
      return route.fulfill({ status: 201, json: { flow: { id: FLOW.id, name: 'Made here', status: 'draft', channel_scope: 'instagram', caption_code: 'bxnew1' } } });
    });
    await login(page, fixtures().users.admin);
    await page.goto('/instagram/posts');
    await page.getByRole('button', { name: 'New post' }).click();
    const sheet = page.getByTestId('post-sheet');
    await sheet.getByLabel('Caption').fill('With a link');
    await pickOption(page, sheet.getByLabel('Auto DM'), 'Auto-DM links from comments');
    const setup = page.getByRole('dialog').filter({ hasText: 'When someone comments on' }).last();
    await expect(setup.getByText('This scheduled post').first()).toBeVisible();
    await setup.locator('input[data-field=link_url]').fill('https://example.com/prices');
    await setup.locator('button[type=submit]').click();
    await expect(sheet.getByLabel('Auto DM')).toContainText('Made here');
    await expect(sheet.getByLabel('Caption')).toHaveValue('With a link');
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ wizard: 'comment_links', post_scope: 'caption_code' });
    await sheet.getByRole('button', { name: 'Save as draft' }).click();
    await expect(sheet).toHaveCount(0);
    expect(writes[0].body).toMatchObject({ caption: 'With a link', auto_dm: { flow_id: FLOW.id, code: 'bxnew1' } });
  });
});
