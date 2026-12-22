import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';

// Managed AI PR 5: a workspace that never entered a key saves Settings › AI setup and gets Bodhinox AI,
// which answers in the playground on the platform chat settings (here a local stub started by
// scripts/e2e-server.cjs). The browser never sees the platform key.

async function staffSend(page: Page, method: 'post', url: string, data: unknown) {
  const origin = new URL(page.url()).origin;
  await page.request.get('/api/auth/csrf');
  const cookies = await page.context().cookies();
  const csrf = cookies.find((c) => c.name === '__Host-bnx_csrf' || c.name === 'bnx_csrf');
  return page.request[method](url, { headers: { origin, 'x-csrf-token': decodeURIComponent(csrf?.value ?? '') }, data });
}

test('a new workspace with no key answers in the playground on Bodhinox AI', async ({ page }) => {
  await login(page, fixtures().outsider);

  const before = await (await page.request.get('/api/ai/config')).json();
  expect(before.configured).toBeFalsy();
  expect(before.managed?.available).toBe(true);

  // Saving without a key or key_mode picks Bodhinox AI.
  const saved = await staffSend(page, 'post', '/api/ai/config', { system_prompt: 'You answer for an e2e test shop.' });
  expect(saved.status(), await saved.text()).toBe(200);

  const after = await page.request.get('/api/ai/config');
  const config = await after.json();
  expect(config.key_mode).toBe('managed');
  expect(config.configured).toBe(true);
  expect(await after.text()).not.toContain('e2e-only-platform-chat-key');

  const reply = await staffSend(page, 'post', '/api/ai/playground', { messages: [{ role: 'user', content: 'Are you open today?' }] });
  const body = await reply.json();
  expect(reply.status(), JSON.stringify(body)).toBe(200);
  expect(JSON.stringify(body)).not.toContain('e2e-only-platform-chat-key');
  expect(body.diagnostics?.model).toBe('e2e-managed-model');
  expect(body.reply).toBe('Hello from Bodhinox AI (e2e stub).');
});
