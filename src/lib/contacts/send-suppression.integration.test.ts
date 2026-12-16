// v1.1-i on PostgreSQL: how much an opt-out stops (consent_settings.opt_out_blocks). Meta is never called (fetch is
// stubbed). The default, and the switch off, behave as before; a stronger choice refuses before anything is sent, the
// intent ends 'failed' (never 'unknown', so never "needs review"), and the job does not retry.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as engine from '@/lib/automations/meta-send';
import { sendOrderConfirmation } from '@/lib/commerce/order-confirmation';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withJobScope } from '@/lib/jobs/scope';
import { sendAwayMessage } from '@/lib/inbox/away-message';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { automatedSendStopReason } from '@/lib/whatsapp/bot-pause';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import type { MessageActionsPayload } from '@/lib/whatsapp/ingest';
import { automatedConsentRefusal } from './send-suppression';

const databases = fixtureDatabaseUrls();
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const meta = vi.fn();
let a: TenantFixture, b: TenantFixture, number = '', n = 0;
interface Chat { contact: string; conversation: string }
async function chat(optedOut = true): Promise<Chat> {
  const [{ id: contact }] = await q<{ id: string }>('INSERT INTO contacts(account_id,user_id,phone,name,opted_out_at) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [a.accountId, a.users.owner.userId, `9170${String(Date.now()).slice(-5)}${String(++n).padStart(3, '0')}`, 'Gate', optedOut ? new Date() : null]);
  const [{ id: conversation }] = await q<{ id: string }>('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id',
    [a.accountId, a.users.owner.userId, contact, number]);
  return { contact, conversation };
}
async function inbound(c: Chat, text: string): Promise<MessageActionsPayload> {
  const metaMessageId = `wamid.${randomUUID()}`;
  const [{ id }] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
    VALUES($1,$2,'customer','text',$3,$4) RETURNING id`, [a.accountId, c.conversation, text, metaMessageId]);
  return { kind: 'message', accountId: a.accountId, userId: a.users.owner.userId, conversationId: c.conversation, contactId: c.contact, messageId: id, metaMessageId,
    interactiveReplyId: null, contentType: 'text', contentText: text, wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false };
}
const strength = (blocks: string, extra: Record<string, unknown> = {}) => {
  const all = { opt_out_blocks: blocks, ...extra }, names = Object.keys(all);
  return q(`INSERT INTO consent_settings(account_id,${names.join(',')}) VALUES($1,${names.map((_, i) => `$${i + 2}`).join(',')})
    ON CONFLICT(account_id) DO UPDATE SET ${names.map((c) => `${c}=EXCLUDED.${c}`).join(',')}`, [a.accountId, ...Object.values(all)]);
};
// As the worker runs them: inside the job's workspace scope.
const inJob = <T>(work: () => Promise<T>) => withJobScope({ accountId: a.accountId, role: 'owner' }, work);
const engineSendText = (args: Parameters<typeof engine.engineSendText>[0]) => inJob(() => engine.engineSendText(args));
const engineSendTemplate = (args: Parameters<typeof engine.engineSendTemplate>[0]) => inJob(() => engine.engineSendTemplate(args));
const base = (c: Chat) => ({ accountId: a.accountId, userId: a.users.owner.userId, conversationId: c.conversation, contactId: c.contact });
const intents = (like: string) => q('SELECT status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [a.accountId, like]);

describe.skipIf(!databases)('opt-out strength on PostgreSQL (v1.1-i)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'consent-gate' }));
    const digits = `63${Date.now()}`;
    number = (await q<{ id: string }>(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name,waba_id,is_default)
      VALUES($1,$2,$3,$4,'connected','Line',$5,false) RETURNING id`, [a.accountId, a.users.owner.userId, digits, encrypt('test-only-token'), `waba-${digits}`]))[0].id;
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,waba_id)
      VALUES($1,$2,'order_note','en_US','Utility','APPROVED','Your order is confirmed.',$3)`, [a.accountId, a.users.owner.userId, `waba-${digits}`]);
    await q(`INSERT INTO workspace_inbox_settings(account_id,timezone,working_hours,away_message_enabled,away_message) VALUES($1,'UTC','{"mon":[{"start":"00:00","end":"00:01"}]}'::jsonb,true,'We are away.')
      ON CONFLICT(account_id) DO UPDATE SET timezone='UTC', working_hours='{"mon":[{"start":"00:00","end":"00:01"}]}'::jsonb, away_message_enabled=true, away_message='We are away.'`, [a.accountId]);
  });
  beforeEach(async () => {
    vi.stubEnv('CONSENT_STATUS_V2_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    meta.mockReset();
    meta.mockImplementation(async () => new Response(JSON.stringify({ messages: [{ id: `wamid.out.${randomUUID()}` }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', meta);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await q('DELETE FROM consent_settings WHERE account_id=$1', [a.accountId]);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) {
      await q('DELETE FROM outbound_intents WHERE account_id=$1', [a.accountId]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });

  const refusals = async (c: Chat) => [
    await automatedConsentRefusal(a.accountId, { conversationId: c.conversation }, 'automated'),
    await automatedConsentRefusal(a.accountId, { contactId: c.contact }, 'utility'),
  ];

  it('reads nothing while the switch is off', async () => {
    const c = await chat();
    await strength('all_automated');
    vi.stubEnv('CONSENT_STATUS_V2_ENABLED', '');
    const spy = vi.spyOn(getWorkerPrisma(), '$transaction');
    expect(await refusals(c)).toEqual([null, null]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('refuses by the workspace choice, only an opted-out contact, only on WhatsApp, only in its own workspace', async () => {
    const c = await chat();
    expect(await refusals(c)).toEqual([null, null]);
    for (const [blocks, expected] of [
      ['marketing', [null, null]], ['marketing_and_utility', [null, 'Contact opted out']], ['all_automated', ['Contact opted out', 'Contact opted out']],
    ] as const) {
      await strength(blocks);
      expect(await refusals(c), blocks).toEqual(expected);
    }
    expect(await refusals(await chat(false))).toEqual([null, null]);
    expect(await automatedConsentRefusal(b.accountId, { conversationId: c.conversation }, 'automated')).toBeNull();
    expect(await automatedSendStopReason(a.accountId, c.conversation)).toBe('opted_out');
  });

  it('never refuses an Instagram conversation', async () => {
    await strength('all_automated');
    const c = await chat();
    const [{ id: account }] = await q<{ id: string }>(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop','test-only',$3,$4) RETURNING id`, [a.accountId, `18${Date.now()}`, ['instagram_business_basic'], a.users.owner.userId]);
    const [{ id }] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id`,
      [a.accountId, a.users.owner.userId, c.contact, account]);
    expect(await automatedConsentRefusal(a.accountId, { conversationId: id }, 'automated')).toBeNull();
  });

  it('marketing (the default): automated text, templates and service text go out as before', async () => {
    const c = await chat();
    await inbound(c, 'hello');
    await engineSendText({ ...base(c), text: 'Automated' });
    await engineSendTemplate({ ...base(c), templateName: 'order_note', language: 'en_US', params: [], serviceMessage: true });
    expect(meta).toHaveBeenCalledTimes(2);
  });

  it('marketing_and_utility: a template is refused even as a service message; text still goes', async () => {
    await strength('marketing_and_utility');
    const c = await chat();
    await inbound(c, 'hello');
    for (const serviceMessage of [true, undefined] as const)
      await expect(engineSendTemplate({ ...base(c), templateName: 'order_note', language: 'en_US', params: [], serviceMessage }))
        .rejects.toMatchObject({ name: 'ConsentSuppressedError' });
    expect(meta).not.toHaveBeenCalled();
    await engineSendText({ ...base(c), text: 'Automated' });
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it('an order confirmation template ends as opted_out with a failed intent', async () => {
    await strength('marketing_and_utility');
    await q(`INSERT INTO order_settings(account_id,confirmation_mode,template_name,template_language) VALUES($1,'template','order_note','en_US')
      ON CONFLICT(account_id) DO UPDATE SET confirmation_mode='template', template_name='order_note', template_language='en_US'`, [a.accountId]);
    const c = await chat(), order = { order_id: randomUUID(), order_number: 1, currency: 'INR', total: 0, items: [] };
    const run = () => sendOrderConfirmation({ ...base(c), order: order as unknown as Parameters<typeof sendOrderConfirmation>[0]['order'] });
    expect(await run()).toBe('opted_out');
    expect(await intents(`%order_confirm:${order.order_id}`)).toEqual([{ status: 'failed' }]);
    expect(meta).not.toHaveBeenCalled();
  });

  it('all_automated: the away message is not sent and the inbound job completes; service text still goes', async () => {
    await strength('all_automated');
    const c = await chat(), job = await inbound(c, 'hello');
    expect(await inJob(() => sendAwayMessage({ ...base(c), messageId: job.messageId }))).toBe('opted_out');
    expect(await intents(`%away:${c.conversation}:%`)).toEqual([{ status: 'failed' }]);
    await processInboundActions(await inbound(await chat(), 'hello'));
    expect(meta).not.toHaveBeenCalled();
    await engineSendText({ ...base(c), text: 'Service', serviceMessage: true });
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it.each(['marketing', 'marketing_and_utility', 'all_automated'])('at %s a STOP still gets its confirmation, with and without the button', async (blocks) => {
    for (const resubscribe_button of [false, true]) {
      await strength(blocks, { opt_out_reply: 'You are unsubscribed.', resubscribe_button });
      const c = await chat(false), job = await inbound(c, 'STOP');
      await processInboundActions(job);
      expect((await q('SELECT opted_out_at FROM contacts WHERE id=$1', [c.contact]))[0].opted_out_at).not.toBeNull();
      expect(await intents(`%consent:${job.messageId}:%`)).toEqual([{ status: 'accepted' }]);
    }
  });

  it('with the switch off a saved strength changes nothing', async () => {
    await strength('all_automated');
    vi.stubEnv('CONSENT_STATUS_V2_ENABLED', '');
    const c = await chat(), job = await inbound(c, 'hello');
    expect(await inJob(() => sendAwayMessage({ ...base(c), messageId: job.messageId }))).toBe('sent');
    await engineSendTemplate({ ...base(c), templateName: 'order_note', language: 'en_US', params: [], serviceMessage: true });
    expect(meta).toHaveBeenCalledTimes(2);
  });
});
