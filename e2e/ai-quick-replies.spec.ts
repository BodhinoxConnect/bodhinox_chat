import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';

// Instagram AI Phase 3: an admin writes up to 3 quick replies for an agent's
// Instagram answers. The API refuses more than 3, long or repeated titles; the
// editor shows them (only for an agent that answers on Instagram). Sending is
// covered on a real database (instagram-quick-replies.integration.test.ts):
// local and CI runs leave INSTAGRAM_ENABLED unset.

async function staffSend(page: Page, url: string, data: unknown) {
  const origin = new URL(page.url()).origin;
  await page.request.get('/api/auth/csrf');
  const cookies = await page.context().cookies();
  const csrf = cookies.find((c) => c.name === '__Host-bnx_csrf' || c.name === 'bnx_csrf');
  return page.request.patch(url, { headers: { origin, 'x-csrf-token': decodeURIComponent(csrf?.value ?? '') }, data });
}

test('an admin saves Instagram quick replies for an agent and sees them in the editor', async ({ page }) => {
  // The first visit compiles the AI page in the dev server.
  test.setTimeout(150_000);
  await login(page, fixtures().users.admin);
  const list = await (await page.request.get('/api/ai/agents')).json();
  const agent = (list.agents as Array<{ id: string; name: string; channels: string[] }>).find((a) => a.channels.includes('instagram'));
  expect(agent, JSON.stringify(list)).toBeTruthy();
  const url = `/api/ai/agents/${agent!.id}`;

  for (const bad of [['a', 'b', 'c', 'd'], ['x'.repeat(21)], ['Prices', 'prices'], ['  ']]) {
    expect((await staffSend(page, url, { instagram_quick_replies: bad })).status()).toBe(400);
  }
  const saved = await staffSend(page, url, { instagram_quick_replies: [' See prices ', 'Book a visit'] });
  expect(saved.status(), await saved.text()).toBe(200);
  expect((await saved.json()).agent.instagram_quick_replies).toEqual(['See prices', 'Book a visit']);

  try {
    await page.goto('/agents?tab=agents');
    const card = page.locator('li, article, div').filter({ hasText: agent!.name }).filter({ has: page.getByRole('button', { name: 'Edit', exact: true }) }).last();
    await card.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(page.getByText('Quick replies on Instagram')).toBeVisible();
    await expect(page.getByLabel('Button 1')).toHaveValue('See prices');
    await expect(page.getByLabel('Button 2')).toHaveValue('Book a visit');
    await expect(page.getByLabel('Button 3')).toHaveValue('');
  } finally {
    expect((await staffSend(page, url, { instagram_quick_replies: [] })).status()).toBe(200);
  }
});
