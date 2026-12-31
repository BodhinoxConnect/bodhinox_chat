import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';

// The gallery in the link page's settings card (backlog 302): the keyboard after a removal, the order, a refused file, and what a save
// sends. The switch is off in this environment, so the answers are given here; the server's rules are proven on PostgreSQL in
// link-page-standalone.integration.test.ts.

const file = (n: number) => ({ id: `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`, alt: null, kind: 'video', filename: `clip${n}.mp4`, url: `/clip${n}.mp4` });

test('the link page gallery keeps the keyboard, the order and other admins’ changes', async ({ page }) => {
  test.slow();
  let stored = { enabled: false, bio: 'Hi', links: [], featured_product_ids: [], url: null, image: null, image_url: null, seo_title: null, seo_description: null,
    gallery: Array.from({ length: 24 }, (_, i) => file(i + 1)) };
  let refuse = false;
  const sent: { bio: string; gallery?: { id: string }[] }[] = [];
  await page.route('**/api/commerce/link-page', (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      sent.push(body);
      if (refuse) return route.fulfill({ status: 400, json: { error: 'invalid', code: 'invalid', field: 'gallery.1.id' } });
      const gallery = body.gallery?.map(({ id }: { id: string }) => file(Number(id.slice(-12)))) ?? stored.gallery;
      stored = { ...stored, bio: body.bio, gallery };
    }
    return route.fulfill({ json: { page: stored } });
  });
  await login(page, fixtures().users.admin);
  await page.goto('/commerce/settings?section=marketing');
  const card = page.locator('#link-page');
  const names = () => card.locator('li').evaluateAll((rows) => rows.map((row) => /clip\d+/.exec(row.textContent ?? '')?.[0]));
  const save = async (bio: string) => {
    const count = sent.length;
    await card.getByLabel('Short bio').fill(bio);
    await card.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => sent.length).toBe(count + 1);
    await expect(card.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
    return sent[count].gallery?.map((i) => Number(i.id.slice(-12)));
  };

  // A full list: "Add" is off until the removal is painted, and still gets the focus.
  const add = card.getByRole('button', { name: 'Add picture or video' });
  // The first visit compiles the whole Settings page.
  await expect(add).toBeDisabled({ timeout: 120_000 });
  await card.getByRole('button', { name: 'Remove clip1.mp4', exact: true }).press('Enter');
  await expect(add).toBeFocused();
  for (let n = 24; n > 4; n--) await card.getByRole('button', { name: `Remove clip${n}.mp4`, exact: true }).click();
  expect(await names()).toEqual(['clip2', 'clip3', 'clip4']);

  await card.getByRole('button', { name: 'Move clip4.mp4 up' }).press('Enter');
  expect(await names()).toEqual(['clip2', 'clip4', 'clip3']);

  // A refused file is marked at its own row until the gallery changes.
  refuse = true;
  expect(await save('One')).toEqual([2, 4, 3]);
  const gone = page.getByText('A file is no longer in the library. Remove it and save again.');
  await expect(card.locator('li').nth(1).getByRole('alert')).toHaveText('A file is no longer in the library. Remove it and save again.');
  await expect(gone).toHaveCount(1);
  await card.getByRole('button', { name: 'Remove clip4.mp4' }).click();
  await expect(gone).toHaveCount(0);
  refuse = false;
  expect(await save('Two')).toEqual([2, 3]);

  // Meanwhile another admin changed the gallery: a save of the bio alone does not name it, and the list the answer brings is the new base.
  stored = { ...stored, gallery: [file(7), file(8)] };
  expect(await save('Three')).toBeUndefined();
  await expect.poll(names).toEqual(['clip7', 'clip8']);
  expect(await save('Four')).toBeUndefined();
  await card.getByRole('button', { name: 'Move clip8.mp4 up' }).press('Enter');
  expect(await save('Five')).toEqual([8, 7]);
});
