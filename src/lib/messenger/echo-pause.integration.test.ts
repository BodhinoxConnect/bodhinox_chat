// v2.3-g on PostgreSQL: a reply from Facebook's Page inbox or another app pauses the bot, our own sends do not. Through the real webhook job.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { liveFlow, APP_ID, customerSays, messengerOn, newCustomer, newPage, one, q, runs, setPlan, stubMeta, type Customer } from '@/test/messenger-chats';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { handleMessengerJob } from './jobs';
import { keptFields } from './parse';
import { processMessengerWebhookJob } from './process-webhook';

const MINUTE = 60_000;

describe.skipIf(!fixtureDatabaseUrls())('[v2.3-g] a reply outside our inbox pauses the bot', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, page = '', pageId = '', c: Customer;
  let sent: ReturnType<typeof stubMeta>['sent'], meta: ReturnType<typeof stubMeta>['meta'];
  const echo = async (mid: string, appId?: string | number, at = Date.now()) => {
    const raw = { sender: { id: pageId }, recipient: { id: c.psid }, timestamp: at, message: { is_echo: true, mid, text: 'a person', ...(appId === undefined ? {} : { app_id: appId }) } };
    const id = await one("INSERT INTO webhook_receipts(provider,dedupe_key,payload,status) VALUES('meta_messenger',$1,$2,'pending')",
      [randomUUID(), JSON.stringify({ pageId, messengerPageId: page, events: [{ sender: raw.sender, recipient: raw.recipient, ...keptFields(raw) }] })]);
    await processMessengerWebhookJob({ receiptId: id });
  };
  const pause = async () => (await q<{ bot_paused: boolean; until: Date | null }>('SELECT bot_paused, bot_paused_until AS until FROM conversations WHERE id=$1', [c.chat]))[0];
  const minutesLeft = async () => { const p = await pause(); return p.bot_paused ? Math.round((p.until!.getTime() - Date.now()) / MINUTE) : 0; };
  const checks = () => q<{ payload: Record<string, unknown>; wait: number }>(`SELECT payload, extract(epoch FROM run_at-created_at)::float AS wait FROM jobs
    WHERE tenant_id=$1 AND type='messenger.echo_pause' AND payload->>'conversationId'=$2`, [a.accountId, c.chat]);
  const check = async () => { for (const job of await checks()) await handleMessengerJob(a.accountId, 'messenger.echo_pause', job.payload); };

  beforeAll(async () => { pair = await createTenantPair({ label: 'messenger-echo' }); a = pair.a; await setPlan(a.accountId, true); }, 120_000);
  beforeEach(async () => {
    messengerOn();
    ({ sent, meta } = stubMeta());
    page = await newPage(a);
    [{ page_id: pageId }] = await q<{ page_id: string }>('SELECT page_id FROM messenger_pages WHERE id=$1', [page]);
    c = await newCustomer(a, page);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => { await cleanupTenants([pair.a.accountId, pair.b.accountId]).catch(() => undefined); await closeFixture(); await disconnectDatabases(); });

  it("another app's echo pauses for 60 minutes at once, and a waiting flow does not answer", async () => {
    await liveFlow(a, ['keyword', { keywords: ['hi'], match_type: 'exact' }], { ask: ['collect_input', { prompt_text: 'Name?', var_key: 'n', next_node_key: 'end' }], end: ['end', {}] });
    await customerSays(a, c, 'hi');
    expect(sent).toHaveLength(1);
    await echo('m_inbox_1', '263902037430900');
    expect([await minutesLeft(), await checks()]).toEqual([60, []]);
    await customerSays(a, c, 'Asha');
    expect(sent).toHaveLength(1);
    expect((await runs(c.chat))[0].current_node_key).toBe('ask');
  });

  it('our own echo never does, also not from the flow it came from', async () => {
    await echo('m_own', APP_ID);
    await echo('m_own_number', Number(APP_ID));
    expect([await minutesLeft(), await checks(), await q("SELECT 1 FROM messages WHERE conversation_id=$1", [c.chat])]).toEqual([0, [], []]);
  });

  it('an echo without an app is looked at after 30 seconds: a person pauses the bot, a send of ours that stored its row meanwhile does not', async () => {
    await echo('m_unnamed');
    const [job] = await checks();
    expect([await minutesLeft(), Math.round(job.wait)]).toEqual([0, 30]);
    await check();
    expect(await minutesLeft()).toBe(60);

    c = await newCustomer(a, page);
    await echo('m_ours');
    await q("DELETE FROM messages WHERE message_id='m_ours'");
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status) VALUES($1,$2,'bot','text','ours','m_ours','sent')", [a.accountId, c.chat]);
    await check();
    expect(await minutesLeft()).toBe(0);
  });

  it("the echo of a flow's own message that comes before its row: one bot message stays, and the check does not pause", async () => {
    await liveFlow(a, ['keyword', { keywords: ['early'], match_type: 'exact' }], { say: ['send_message', { text: 'Hello', next_node_key: 'end' }], end: ['end', {}] });
    meta.answer = async () => { await echo('m_early'); return new Response(JSON.stringify({ message_id: 'm_early' })); };
    await customerSays(a, c, 'early');
    expect(await q("SELECT sender_type, content_text FROM messages WHERE conversation_id=$1 AND message_id='m_early'", [c.chat])).toEqual([{ sender_type: 'bot', content_text: 'Hello' }]);
    expect(await checks()).toHaveLength(1);
    await check();
    expect(await minutesLeft()).toBe(0);
  });

  it('without our own app id a named app proves nothing: the check decides', async () => {
    vi.stubEnv('META_APP_ID', '');
    await echo('m_maybe', '263902037430900');
    expect([await minutesLeft(), (await checks()).length]).toEqual([0, 1]);
  });

  it('counts from the echo itself, once, and never shortens a longer pause', async () => {
    await echo('m_old', '263902037430900', Date.now() - 50 * MINUTE);
    expect(await minutesLeft()).toBe(10);
    await q('UPDATE conversations SET bot_paused=false, bot_paused_until=NULL WHERE id=$1', [c.chat]);
    await echo('m_old', '263902037430900', Date.now() - 50 * MINUTE);
    await echo('m_very_old', '263902037430900', Date.now() - 61 * MINUTE);
    expect(await minutesLeft()).toBe(0);
    await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [c.chat]);
    await echo('m_new', '263902037430900');
    expect(await pause()).toEqual({ bot_paused: true, until: null });
  });

  it("never touches another workspace's chat", async () => {
    await expect(handleMessengerJob(pair.b.accountId, 'messenger.echo_pause', { accountId: a.accountId, conversationId: c.chat, messageId: 'm_x' })).rejects.toThrow('tenant mismatch');
    await echo('m_unnamed');
    await handleMessengerJob(pair.b.accountId, 'messenger.echo_pause', { accountId: pair.b.accountId, conversationId: c.chat, messageId: 'm_unnamed' });
    expect(await minutesLeft()).toBe(0);
  });
});
