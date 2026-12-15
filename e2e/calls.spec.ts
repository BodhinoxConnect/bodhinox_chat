import { expect, test, type BrowserContext, type Page } from '@playwright/test';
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
    "UPDATE whatsapp_calls SET status='missed', sdp_offer=NULL, sdp_answer=NULL, ended_at=now() WHERE whatsapp_config_id=$1 AND status IN ('ringing','accepted')",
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
      "UPDATE whatsapp_calls SET status='completed', ended_at=now(), sdp_offer=NULL, sdp_answer=NULL WHERE id=$1 AND status IN ('ringing','accepted')", [id]));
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
