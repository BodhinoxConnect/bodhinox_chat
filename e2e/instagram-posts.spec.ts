import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { confirmInApp, pickTomorrow } from './ui';

// v3.3-d: Instagram > Posts in a real browser. The local server keeps Instagram and posting off, so the routes are played by
// Playwright and nothing reaches Instagram.
const ACCOUNT = { id: '11111111-1111-4111-8111-111111111111', igUserId: '17841400000000001', username: 'e2e_shop', name: null, status: 'active', scopes: [],
  missingScopes: { dm: [], comments: [] }, connectedAt: '2026-12-05T08:00:00.000Z', disconnectedAt: null, connectionKind: 'unified', publishAllowed: true };
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
type Post = Record<string, unknown> & { id: string; status: string; version: number };
const post = (extra: Partial<Post>): Post => ({
  id: '22222222-2222-4222-8222-222222222222', instagramAccountId: ACCOUNT.id, accountUsername: ACCOUNT.username, kind: 'picture', caption: 'First post', shareToFeed: true,
  status: 'draft', version: 1, scheduledAt: null, publishedAt: null, permalink: null, reasonCode: null, createdBy: null,
  createdAt: '2026-12-30T08:00:00.000Z', updatedAt: '2026-12-30T08:00:00.000Z', files: [], ...extra,
});

/** Instagram on, and the posts API with these posts; gives back every write. */
async function standIn(page: Page, posts: Post[], { publishingEnabled = true, publishAllowed = true } = {}) {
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
    const path = new URL(request.url()).pathname.replace('/api/instagram/posts', '');
    if (path.startsWith('/media')) {
      return request.method() === 'GET' ? route.fulfill({ contentType: 'image/png', body: PIXEL })
        : route.fulfill({ status: 201, json: { media: { id: '33333333-3333-4333-8333-333333333333', mediaKind: 'picture', contentType: 'image/jpeg', byteSize: 70, width: 1080, height: 1080 } } });
    }
    if (request.method() === 'GET') {
      const one = posts.find((p) => path === `/${p.id}`);
      return path ? route.fulfill(one ? { json: { post: one } } : { status: 404, json: { error: 'not_found', message: 'x' } })
        : route.fulfill({ json: { posts, total: posts.length, page: 0, pageSize: 25, publishingEnabled } });
    }
    const body = JSON.parse(request.postData() ?? '{}') as Record<string, unknown>;
    writes.push({ method: request.method(), path, body });
    if (!path) {
      posts.unshift(post({ id: `44444444-4444-4444-8444-44444444444${posts.length}`, caption: body.caption, status: body.mode === 'draft' ? 'draft' : 'scheduled', scheduledAt: body.scheduled_at ?? null }));
      return route.fulfill({ status: 201, json: { post: posts[0] } });
    }
    const one = posts.find((p) => path.startsWith(`/${p.id}`))!;
    one.version += 1;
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
});
