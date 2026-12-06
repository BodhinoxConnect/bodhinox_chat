import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { fixtures, login } from './fixtures';
import { drainInstagramDm, removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

// Phase 11 (Instagram). Local and CI runs leave INSTAGRAM_ENABLED unset, so
// every Instagram part must show its "not enabled" state, connect must answer
// the fixed 503, the callback must redirect back to Settings with
// code=instagram_not_enabled, and the browser must never reach instagram.com
// or graph.instagram.com.

// Where the Instagram card lives in Settings (INSTAGRAM_SETTINGS_PATH in src/lib/instagram/connection.ts).
const INSTAGRAM_SETTINGS_URL = '/settings?tab=instagram';

/** Collects every request the page makes to an Instagram host. */
function watchInstagramRequests(page: Page): string[] {
  const hits: string[] = [];
  page.on('request', (request) => {
    let host = '';
    try {
      host = new URL(request.url()).hostname;
    } catch {
      return;
    }
    if (host === 'instagram.com' || host.endsWith('.instagram.com')) hits.push(host);
  });
  return hits;
}

async function staffPost(page: Page, url: string) {
  const origin = new URL(page.url()).origin;
  await page.request.get('/api/auth/csrf');
  const cookies = await page.context().cookies();
  const csrf = cookies.find((c) => c.name === '__Host-bnx_csrf' || c.name === 'bnx_csrf');
  return page.request.post(url, {
    headers: { origin, 'x-csrf-token': decodeURIComponent(csrf?.value ?? '') },
    data: {},
  });
}

test.describe('instagram with INSTAGRAM_ENABLED unset', () => {
  test('Settings shows Instagram as not available, with no connect button', async ({ page }) => {
    const hits = watchInstagramRequests(page);
    await login(page, fixtures().users.admin);
    // Stage 1: a channel the workspace cannot use has no Settings tab; the old
    // link opens Settings › Channels, which says why Instagram is unavailable.
    await page.goto(INSTAGRAM_SETTINGS_URL);
    const instagram = page.locator('[data-channel-row="instagram"]');
    await expect(instagram).toHaveAttribute('data-channel-state', 'unavailable');
    await expect(instagram.getByText("Instagram isn't available yet.")).toBeVisible();
    await expect(instagram.getByRole('switch')).toBeDisabled();
    const rail = page.getByRole('navigation', { name: 'Settings sections' });
    await expect(rail.getByRole('button', { name: 'Channels', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(rail.getByRole('button', { name: 'Instagram', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Connect Instagram' })).toHaveCount(0);
    expect(hits).toEqual([]);
  });

  test('the inbox has no Instagram banner or channel filter', async ({ page }) => {
    const hits = watchInstagramRequests(page);
    await login(page, fixtures().users.agent);
    await page.goto('/inbox');
    await expect(page.getByRole('main')).toBeVisible();
    await expect(page.getByText('Instagram needs reconnecting')).toHaveCount(0);
    await expect(page.getByText('Instagram account disconnected')).toHaveCount(0);
    // The filter trigger is labelled "Channel: <selection>", never bare "Channel".
    await expect(page.getByLabel(/^Channel:/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Channel:/ })).toHaveCount(0);
    await expect(page.getByText('All channels')).toHaveCount(0);
    expect(hits).toEqual([]);
  });

  test('status answers enabled:false, connect answers 503 and the callback redirects for an admin', async ({ page }) => {
    const hits = watchInstagramRequests(page);
    await login(page, fixtures().users.admin);
    await page.goto('/inbox');

    const status = await page.request.get('/api/instagram/status');
    expect(status.status()).toBe(200);
    const body = await status.json();
    expect(body.enabled).toBe(false);
    expect(body.reason).toBe('flag_off');
    expect(JSON.stringify(body)).not.toMatch(/secret|token/i);

    const connect = await staffPost(page, '/api/instagram/connect');
    expect(connect.status()).toBe(503);
    expect((await connect.json()).error).toBe('instagram_not_enabled');
    expect(connect.headers()['location']).toBeUndefined();

    // The callback is a browser navigation, so while off it redirects back to
    // Settings with the fixed code and never exchanges the code with Instagram.
    const callback = await page.request.get('/api/instagram/callback?code=e2e&state=e2e', { maxRedirects: 0 });
    expect(callback.status()).toBe(303);
    const location = new URL(callback.headers()['location'] ?? '', page.url());
    expect(location.hostname).not.toMatch(/instagram\.com$/);
    expect(location.pathname).toBe('/settings');
    expect(location.searchParams.get('instagram')).toBe('error');
    expect(location.searchParams.get('code')).toBe('instagram_not_enabled');

    expect(hits).toEqual([]);
  });

  test('connect answers 503 before any session check', async ({ request }) => {
    const connect = await request.post('/api/instagram/connect', { data: {} });
    expect(connect.status()).toBe(503);
    expect((await connect.json()).error).toBe('instagram_not_enabled');
  });
});

// Instagram AI Phase 1: an Instagram DM in a workspace with the Instagram
// auto-reply switch on gets one AI reply (stored as a bot message marked
// ai_generated, which the inbox badges "AI"), sent through the Instagram
// sender after the burst wait; with the switch off, none. The dev server keeps
// Instagram off, so the DM is delivered and its jobs run by a child process with
// test-only Instagram settings (drainInstagramDm); Meta is never called and the
// model is the dev server's local OpenAI-compatible stub.
test.describe('[IG-AI-01] Instagram AI auto-reply', () => {
  let workspace: Workspace;
  const seed = String(Date.now()).slice(-9);
  const accountIgId = `85${seed}`;
  const aiPort = Number(process.env.E2E_AI_PORT || 3126);

  test.beforeAll(async () => {
    workspace = await seedWorkspace('instagram-ai');
    // Imported only now: the module reads ENCRYPTION_KEY when it loads.
    const { encrypt } = await import('../src/lib/whatsapp/encryption');
    await withDb(async (db) => {
      await db.query(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
        VALUES($1,$2,'e2e_shop',$3,ARRAY['instagram_business_basic','instagram_business_manage_messages'],$4)`,
      [workspace.accountId, accountIgId, encrypt('e2e-only-ig-token'), workspace.owner.id]);
      await db.query(`INSERT INTO ai_configs(account_id,provider,model,base_url,api_key,is_active,auto_reply_enabled,instagram_auto_reply_enabled,created_by)
        VALUES($1,'openai_compatible','e2e-model',$2,$3,true,false,true,$4)`,
      [workspace.accountId, `http://127.0.0.1:${aiPort}/v1`, encrypt('e2e-only-ai-key'), workspace.owner.id]);
    });
  });
  test.afterAll(async () => {
    await withDb((db) => db.query("DELETE FROM webhook_receipts WHERE provider='meta_instagram' AND payload::text LIKE $1", [`%${accountIgId}%`]));
    await removeWorkspaces([workspace.accountId], [workspace.owner.id]);
  });

  const repliesTo = (customerIgsid: string) => withDb(async (db) => (await db.query(
    `SELECT m.sender_type, m.ai_generated, m.content_text FROM messages m
     JOIN conversations v ON v.id=m.conversation_id
     JOIN contact_channel_identities i ON i.account_id=v.account_id AND i.contact_id=v.contact_id AND i.instagram_account_id=v.instagram_account_id
     WHERE m.account_id=$1 AND i.external_id=$2 AND v.channel='instagram' AND m.sender_type<>'customer' ORDER BY m.created_at`,
    [workspace.accountId, customerIgsid])).rows as { sender_type: string; ai_generated: boolean; content_text: string }[]);

  test('with the switch on, an inbound DM gets exactly one bot reply badged AI', async () => {
    const customer = `96${seed}`;
    drainInstagramDm({ accountId: workspace.accountId, accountIgId, customerIgsid: customer, text: `Are you open today? ${randomUUID()}` });
    // On failure the message names the AI activity reasons and job states (no customer text).
    const why = await withDb(async (db) => JSON.stringify({
      events: (await db.query('SELECT outcome, reason FROM ai_reply_events WHERE account_id=$1', [workspace.accountId])).rows,
      jobs: (await db.query('SELECT type, status, last_error FROM jobs WHERE tenant_id=$1', [workspace.accountId])).rows,
    }));
    expect(await repliesTo(customer), why).toEqual([
      { sender_type: 'bot', ai_generated: true, content_text: 'Hello from Bodhinox AI (e2e stub).' },
    ]);
  });

  test('with the switch off, an inbound DM gets no AI reply', async () => {
    await withDb((db) => db.query('UPDATE ai_configs SET instagram_auto_reply_enabled=false WHERE account_id=$1', [workspace.accountId]));
    const customer = `97${seed}`;
    drainInstagramDm({ accountId: workspace.accountId, accountIgId, customerIgsid: customer, text: `Are you open today? ${randomUUID()}` });
    // The DM itself was stored (the pipeline ran), and the AI stayed quiet.
    const stored = await withDb(async (db) => (await db.query(
      `SELECT count(*)::int AS n FROM messages m JOIN conversations v ON v.id=m.conversation_id
       JOIN contact_channel_identities i ON i.account_id=v.account_id AND i.contact_id=v.contact_id AND i.instagram_account_id=v.instagram_account_id
       WHERE m.account_id=$1 AND i.external_id=$2 AND m.sender_type='customer'`, [workspace.accountId, customer])).rows[0].n as number);
    expect(stored).toBe(1);
    expect((await repliesTo(customer)).filter((m) => m.ai_generated)).toEqual([]);
  });
});
