import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// v2.0-b answering WhatsApp calls in the dashboard (WHATSAPP_CALLING_ENABLED and NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED
// come from scripts/e2e-server.cjs). Ringing calls are seeded straight into the test database with a real SDP offer
// made in the page. Meta is never contacted: the browser's answer and hang-up requests are fulfilled here while the
// test updates the row itself, Decline is never pressed, and the number's token is not even decryptable.

// Generous waits: the dev server compiles pages on first visit, which can stall a page for many seconds. A call rings for
// 90 seconds, so these stay inside it.
test.use({ launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] } });

let numberId = '';
let contactId = '';
let seq = 0;

async function db<T>(fn: (client: Awaited<ReturnType<typeof testDatabase>>) => Promise<T>): Promise<T> {
  const client = await testDatabase();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

test.beforeAll(async () => {
  const { accountA, users, runId } = fixtures();
  await db(async (client) => {
    numberId = (await client.query<{ id: string }>(
      `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name)
       VALUES($1,$2,$3,'unused','connected','Calls line') RETURNING id`,
      [accountA, users.owner.id, `e2ecalls${runId}${Date.now()}`],
    )).rows[0].id;
    await client.query(
      "INSERT INTO whatsapp_call_settings(account_id,whatsapp_config_id,calling_enabled,sync_state) VALUES($1,$2,true,'applied')",
      [accountA, numberId],
    );
    contactId = (await client.query<{ id: string }>(
      'INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
      [accountA, users.owner.id, `Caller ${runId}`, `1417${String(Date.now()).slice(-7)}`],
    )).rows[0].id;
  });
});

test.afterAll(async () => {
  // Removing the number removes its calls and call settings (cascade).
  if (numberId) await db((client) => client.query('DELETE FROM whatsapp_config WHERE id=$1', [numberId]));
});

test.afterEach(async () => {
  await db((client) => client.query(
    "UPDATE whatsapp_calls SET status='missed', sdp_offer=NULL, sdp_answer=NULL, ended_at=now() WHERE whatsapp_config_id=$1 AND direction='inbound' AND status IN ('ringing','accepted')",
    [numberId],
  ));
  await db((client) => client.query(
    "UPDATE whatsapp_calls SET status='failed', sdp_answer=NULL, ended_at=now() WHERE whatsapp_config_id=$1 AND direction='outbound' AND status IN ('dialing','accepted')",
    [numberId],
  ));
});

async function realOffer(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const pc = new RTCPeerConnection();
    pc.addTransceiver('audio', { direction: 'sendrecv' });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const sdp = offer.sdp ?? '';
    pc.close();
    return sdp;
  });
}

async function ring(page: Page): Promise<string> {
  const { accountA } = fixtures();
  const sdp = await realOffer(page);
  seq++;
  return db(async (client) => (await client.query<{ id: string }>(
    `INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,started_at,last_event_at,sdp_offer)
     VALUES($1,$2,$3,'inbound','ringing',$4,now(),now(),$5) RETURNING id`,
    [accountA, numberId, `wacid.e2e.${fixtures().runId}.${seq}.${Date.now()}`, contactId, sdp],
  )).rows[0].id);
}

const callRow = (id: string) => db(async (client) => (await client.query<{ status: string; answered_by: string | null }>(
  'SELECT status, answered_by::text AS answered_by FROM whatsapp_calls WHERE id=$1', [id])).rows[0]);

/** Answer and hang-up never reach the server (so never Meta): the row is moved here instead. */
async function stubMeta(context: BrowserContext) {
  await context.route('**/api/calls/*/answer', async (route) => {
    const id = route.request().url().split('/api/calls/')[1].split('/')[0];
    await db((client) => client.query(
      "UPDATE whatsapp_calls SET status='accepted', accepted_at=now(), sdp_offer=NULL, updated_at=now() WHERE id=$1", [id]));
    await route.fulfill({ status: 200, json: { status: 'accepted', accepted_at: new Date().toISOString() } });
  });
  await context.route('**/api/calls/*/hangup', async (route) => {
    const id = route.request().url().split('/api/calls/')[1].split('/')[0];
    await db((client) => client.query(
      "UPDATE whatsapp_calls SET status='completed', ended_at=now(), sdp_offer=NULL, sdp_answer=NULL WHERE id=$1 AND status IN ('ringing','dialing','accepted')", [id]));
    await route.fulfill({ status: 200, json: { status: 'ending' } });
  });
  await context.route('**/api/calls/*/reject', (route) => route.fulfill({ status: 500, json: { error: 'not in e2e' } }));
}

test('an incoming call rings, is answered with a real claim, survives navigation and ends', async ({ page, context }) => {
  test.setTimeout(180_000);
  const { users, runId } = fixtures();
  await stubMeta(context);
  await login(page, users.owner);
  const id = await ring(page);

  const banner = page.getByTestId('incoming-call');
  await expect(banner).toContainText(`Caller ${runId}`, { timeout: 40_000 });
  await expect(banner).toContainText('Calls line');
  // The poll timers run in the worker (a background tab would otherwise poll once a minute): the CSP must let it load.
  expect(page.workers().map((worker) => new URL(worker.url()).pathname)).toContain('/call-timer-worker.js');
  await banner.getByTestId('call-answer').click();

  const bar = page.getByTestId('call-bar');
  await expect(bar).toBeVisible({ timeout: 40_000 });
  await expect(bar.getByTestId('call-timer')).toHaveText(/^\d\d:\d\d$/, { timeout: 40_000 });
  expect((await callRow(id)).answered_by).toBe(users.owner.id);
  await expect(banner).toBeHidden();

  const mute = bar.getByTestId('call-mute');
  await mute.click();
  await expect(mute).toHaveAttribute('aria-pressed', 'true');
  await mute.click();
  await expect(mute).toHaveAttribute('aria-pressed', 'false');
  const hold = bar.getByTestId('call-hold');
  await hold.click();
  await expect(hold).toHaveAttribute('aria-pressed', 'true');
  await hold.click();
  await expect(hold).toHaveAttribute('aria-pressed', 'false');

  await page.locator('aside.studio-sidebar').getByRole('link', { name: /contacts/i }).first().click();
  // The dev server compiles /contacts on first visit.
  await expect(page).toHaveURL(/\/contacts/, { timeout: 60_000 });
  await expect(page.getByTestId('call-bar')).toBeVisible();

  await page.getByTestId('call-end').click();
  await expect(page.getByTestId('call-bar')).toBeHidden({ timeout: 40_000 });
  expect((await callRow(id)).status).toBe('completed');
});

test('two members ring; when the owner answers the agent stops ringing', async ({ browser }) => {
  test.setTimeout(180_000);
  const { users } = fixtures();
  const ownerContext = await browser.newContext();
  const agentContext = await browser.newContext();
  try {
    await stubMeta(ownerContext);
    await stubMeta(agentContext);
    const ownerPage = await ownerContext.newPage();
    const agentPage = await agentContext.newPage();
    await login(ownerPage, users.owner);
    await login(agentPage, users.agent);
    const id = await ring(ownerPage);
    await expect(ownerPage.getByTestId('incoming-call')).toBeVisible({ timeout: 40_000 });
    await expect(agentPage.getByTestId('incoming-call')).toBeVisible({ timeout: 40_000 });
    await ownerPage.getByTestId('call-answer').click();
    await expect(ownerPage.getByTestId('call-bar')).toBeVisible({ timeout: 40_000 });
    await expect(agentPage.getByTestId('incoming-call')).toBeHidden({ timeout: 40_000 });
    expect((await callRow(id)).answered_by).toBe(users.owner.id);
    await ownerPage.getByTestId('call-end').click();
    await expect(ownerPage.getByTestId('call-bar')).toBeHidden({ timeout: 40_000 });
  } finally {
    await ownerContext.close();
    await agentContext.close();
  }
});

test('a refused microphone shows a message and leaves the call ringing for others', async ({ page, context }) => {
  test.setTimeout(180_000);
  const { users } = fixtures();
  await stubMeta(context);
  await context.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('denied', 'NotAllowedError'));
  });
  await login(page, users.owner);
  const id = await ring(page);
  const banner = page.getByTestId('incoming-call');
  await expect(banner).toBeVisible({ timeout: 40_000 });
  await banner.getByTestId('call-answer').click();
  await expect(banner).toContainText('Allow microphone access');
  expect(await callRow(id)).toEqual({ status: 'ringing', answered_by: null });
});

test('call history lists a missed call: the header link, the Missed tab, the chat line and the row mark', async ({ page }) => {
  test.setTimeout(180_000);
  const { accountA, users, runId } = fixtures();
  const name = `History ${runId}`;
  const conversationId = await db(async (client) => {
    const contact = (await client.query<{ id: string }>('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
      [accountA, users.owner.id, name, `1418${String(Date.now()).slice(-7)}`])).rows[0].id;
    const conversation = (await client.query<{ id: string }>(
      `INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status,last_message_text,last_message_at)
       VALUES($1,$2,$3,$4,'open','Hello',now()) RETURNING id`, [accountA, users.owner.id, contact, numberId])).rows[0].id;
    await client.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','Hello',now() - interval '1 hour')",
      [accountA, conversation]);
    await client.query(
      `INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,answered_by,started_at,accepted_at,ended_at,duration_seconds,last_event_at)
       VALUES($1,$2,$3,'inbound','completed',$5,$6,$7,now() - interval '30 minutes',now() - interval '29 minutes',now() - interval '27 minutes',125,now()),
         ($1,$2,$4,'inbound','missed',$5,$6,NULL,now() - interval '5 minutes',NULL,now() - interval '4 minutes',NULL,now())`,
      [accountA, numberId, `wacid.e2e.history.${runId}.${Date.now()}.1`, `wacid.e2e.history.${runId}.${Date.now()}.2`, contact, conversation, users.owner.id]);
    return conversation;
  });
  await login(page, users.owner);
  await page.goto(`/inbox?c=${conversationId}`);
  // Two calls among the messages, and the mark on the chat's row.
  await expect(page.locator('[data-call-line="missed"]').first()).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-call-line="completed"]').first()).toContainText('2 min 5 s');
  await expect(page.locator('[data-row-missed-call]').first()).toBeVisible({ timeout: 40_000 });

  await page.locator('[data-calls-link], [data-rail-item="calls"]').first().click();
  await expect(page).toHaveURL(/\/inbox\/calls$/, { timeout: 60_000 });
  const rows = page.locator('[data-call-row]').filter({ hasText: name });
  await expect(rows).toHaveCount(2, { timeout: 40_000 });
  await page.getByRole('tab', { name: 'Missed' }).click();
  await expect(rows).toHaveCount(1, { timeout: 40_000 });
  await expect(rows).toContainText('Not returned');
  await rows.getByRole('link', { name: 'Open chat' }).click();
  await expect(page).toHaveURL(new RegExp(`c=${conversationId}`), { timeout: 60_000 });
});

// v2.0-c calling the customer. Placing a call and asking permission are fulfilled here, so Meta is never contacted.
test('call permission: ask first, then call the customer from the chat', async ({ page, context }) => {
  test.setTimeout(180_000);
  const { accountA, users, runId } = fixtures();
  const name = `Permission ${runId}`;
  const { contact, conversationId } = await db(async (client) => {
    const contact = (await client.query<{ id: string }>('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
      [accountA, users.owner.id, name, `1419${String(Date.now()).slice(-7)}`])).rows[0].id;
    const conversationId = (await client.query<{ id: string }>(
      `INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status,last_message_text,last_message_at)
       VALUES($1,$2,$3,$4,'open','Hello',now()) RETURNING id`, [accountA, users.owner.id, contact, numberId])).rows[0].id;
    await client.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','Hello',now() - interval '1 hour')",
      [accountA, conversationId]);
    return { contact, conversationId };
  });
  await stubMeta(context);
  const asked: unknown[] = [];
  const placed: { call_id: string; sdp_offer: string }[] = [];
  await context.route('**/api/calls/permissions', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    asked.push(route.request().postDataJSON());
    await route.fulfill({ status: 201, json: { message_id: 'e2e', via: 'freeform' } });
  });
  await context.route('**/api/calls', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = route.request().postDataJSON() as { call_id: string; sdp_offer: string };
    placed.push(body);
    await db((client) => client.query(
      `INSERT INTO whatsapp_calls(id,account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,answered_by,started_at,last_event_at)
       VALUES($1,$2,$3,$4,'outbound','dialing',$5,$6,$7,now(),now())`,
      [body.call_id, accountA, numberId, `wacid.e2e.out.${runId}.${Date.now()}`, contact, conversationId, users.owner.id]));
    await route.fulfill({ status: 201, json: { id: body.call_id, status: 'dialing' } });
  });

  await login(page, users.owner);
  await page.goto(`/inbox?c=${conversationId}`);
  const button = page.getByTestId('call-button').first();
  await expect(button).toHaveAttribute('data-call-block', 'no_permission', { timeout: 60_000 });
  await button.click();
  const dialog = page.getByTestId('call-permission-dialog');
  await expect(dialog.locator('[data-permission-via="freeform"]')).toBeVisible();
  await dialog.getByTestId('call-permission-send').click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toMatchObject({ conversation_id: conversationId });

  // The customer allows it: the line in the chat, the chip and the button all follow.
  await db(async (client) => {
    await client.query(
      `INSERT INTO whatsapp_call_permissions(account_id,whatsapp_config_id,contact_id,status,is_permanent) VALUES($1,$2,$3,'granted',true)`,
      [accountA, numberId, contact]);
    await client.query(
      `INSERT INTO whatsapp_call_permission_events(account_id,whatsapp_config_id,contact_id,conversation_id,kind,source,is_permanent,occurred_at)
       VALUES($1,$2,$3,$4,'granted','user_action',true,now())`, [accountA, numberId, contact, conversationId]);
  });
  await page.reload();
  await expect(page.locator('[data-call-permission-line="granted"]').first()).toContainText('Customer allowed calls', { timeout: 60_000 });
  await expect(button).not.toHaveAttribute('data-call-block', /.+/, { timeout: 40_000 });
  await button.click();
  await expect(page.getByTestId('call-timer')).toHaveText('Calling…', { timeout: 40_000 });
  // The bar shows before the browser has its offer ready to send.
  await expect.poll(() => placed.length, { timeout: 40_000 }).toBe(1);
  expect(placed[0].sdp_offer).toContain('m=audio');
  await page.getByTestId('call-end').click();
  await expect(page.getByTestId('call-bar')).toHaveCount(0, { timeout: 40_000 });
  expect(placed).toHaveLength(1);

  await page.goto('/inbox/calls/permissions');
  await expect(page.locator('[data-permission-row="granted"]').filter({ hasText: name })).toHaveCount(1, { timeout: 60_000 });
});

test('an admin turns call recording on only after confirming that customers are told', async ({ page }) => {
  test.setTimeout(180_000);
  const { accountA, users } = fixtures();
  await db((client) => client.query('DELETE FROM whatsapp_call_recording_settings WHERE account_id=$1', [accountA]));
  await login(page, users.owner);
  await page.goto('/settings?tab=whatsapp');
  await page.locator('[data-wa-tabs]').getByRole('tab', { name: 'Calls', exact: true }).click();
  const card = page.getByTestId('call-recording-card');
  await expect(card).toBeVisible({ timeout: 60_000 });
  await card.locator('[data-call-recording-mode]').click();
  await page.getByRole('option', { name: 'Record every call' }).click();
  await card.locator('[data-call-recording-save]').click();
  await expect(card.getByRole('alert')).toBeVisible();
  const mode = () => db(async (client) => (await client.query<{ mode: string }>(
    'SELECT mode FROM whatsapp_call_recording_settings WHERE account_id=$1', [accountA])).rows[0]?.mode);
  expect(await mode()).toBeUndefined();
  await card.locator('[data-call-recording-consent]').click();
  await card.locator('[data-call-recording-save]').click();
  await expect.poll(mode, { timeout: 30_000 }).toBe('all');
  await expect(card.locator('[data-call-recording-consent]')).toHaveCount(0);
  await db((client) => client.query('DELETE FROM whatsapp_call_recording_settings WHERE account_id=$1', [accountA]));
});

// v2.0-h sending a ringing call to a teammate and joining a live call (WHATSAPP_CALL_BRIDGE_ENABLED and its build variable
// come from scripts/e2e-server.cjs). The two browsers really connect to each other, over loopback; the hang-up of the
// teammate who leads the call is fulfilled here like the others, so Meta is never contacted.
async function twoMembers(browser: Browser) {
  const { accountA, users } = fixtures();
  const contexts = [await browser.newContext(), await browser.newContext()];
  const pages: Page[] = [];
  for (const [i, user] of [users.owner, users.agent].entries()) {
    await stubMeta(contexts[i]);
    await contexts[i].route('**/api/calls/bridges/*/hangup', async (route) => {
      const id = route.request().url().split('/bridges/')[1].split('/')[0];
      await db((client) => client.query(
        "UPDATE whatsapp_calls SET status='completed', ended_at=now(), sdp_offer=NULL, sdp_answer=NULL WHERE id=(SELECT call_id FROM whatsapp_call_bridges WHERE id=$1)", [id]));
      await route.fulfill({ status: 200, json: { status: 'ending' } });
    });
    pages.push(await contexts[i].newPage());
    await login(pages[i], user);
  }
  // A call can only be sent to a member who is online.
  const bothOnline = () => db(async (client) => {
    for (const user of [users.owner, users.agent]) {
      await client.query(`INSERT INTO member_presence(account_id,user_id,status,last_seen_at) VALUES($1,$2,'online',now())
        ON CONFLICT (account_id,user_id) DO UPDATE SET status='online', last_seen_at=now()`, [accountA, user.id]);
    }
  });
  return { ownerPage: pages[0], agentPage: pages[1], bothOnline, agentId: users.agent.id, close: () => Promise.all(contexts.map((context) => context.close())) };
}

test('a ringing call sent to a teammate rings only for them', async ({ browser }) => {
  test.setTimeout(240_000);
  const { ownerPage, agentPage, bothOnline, agentId, close } = await twoMembers(browser);
  try {
    const id = await ring(ownerPage);
    await expect(ownerPage.getByTestId('incoming-call')).toBeVisible({ timeout: 40_000 });
    await bothOnline();
    await ownerPage.getByTestId('call-send-to').click();
    await ownerPage.locator(`[data-call-target="${agentId}"]`).click({ timeout: 40_000 });
    await expect(ownerPage.getByTestId('incoming-call')).toBeHidden({ timeout: 40_000 });
    // The owner still sees who it rings for, and could take it over.
    await expect(ownerPage.getByTestId('call-take-over')).toBeVisible({ timeout: 40_000 });
    await expect(agentPage.getByTestId('incoming-call')).toBeVisible({ timeout: 40_000 });
    expect(await db(async (client) => (await client.query('SELECT ring_user_ids::text[] AS ids FROM whatsapp_calls WHERE id=$1', [id])).rows[0].ids)).toEqual([agentId]);
  } finally {
    await close();
  }
});

test('a teammate joins a live call, gets it handed over and ends it', async ({ browser }) => {
  test.setTimeout(240_000);
  const { ownerPage, agentPage, bothOnline, agentId, close } = await twoMembers(browser);
  try {
    const id = await ring(ownerPage);
    await ownerPage.getByTestId('call-answer').click({ timeout: 40_000 });
    const bar = ownerPage.getByTestId('call-bar');
    await expect(bar.getByTestId('call-timer')).toHaveText(/^\d\d:\d\d$/, { timeout: 40_000 });
    await expect(agentPage.getByTestId('bridge-invite')).toBeHidden();
    await bothOnline();
    await bar.getByTestId('call-add-teammate').click();
    await ownerPage.locator(`[data-call-target="${agentId}"]`).click({ timeout: 40_000 });
    await agentPage.getByTestId('bridge-join').click({ timeout: 40_000 });

    const guestBar = agentPage.getByTestId('bridge-bar');
    await expect(guestBar).toHaveAttribute('data-status', 'joined', { timeout: 40_000 });
    await expect(guestBar.getByTestId('bridge-listen-only')).toHaveAttribute('aria-pressed', 'true');
    await expect(guestBar.getByTestId('bridge-end')).toBeHidden();
    await expect(bar.locator('[data-call-bridge="joined"]')).toBeVisible({ timeout: 40_000 });

    await bar.getByTestId('call-hand-over').click();
    await expect(bar).toContainText('Keep this tab open', { timeout: 40_000 });
    await expect(guestBar.getByTestId('bridge-end')).toBeVisible({ timeout: 40_000 });
    await expect(guestBar.getByTestId('bridge-listen-only')).toHaveAttribute('aria-pressed', 'false');

    await guestBar.getByTestId('bridge-end').click();
    await expect(guestBar).toBeHidden({ timeout: 40_000 });
    await expect(bar).toBeHidden({ timeout: 40_000 });
    expect((await callRow(id)).status).toBe('completed');
  } finally {
    await close();
  }
});
