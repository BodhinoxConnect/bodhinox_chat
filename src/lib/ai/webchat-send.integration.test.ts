// v1.5-i on PostgreSQL: the website chat AI sender stores one bot message per key (a replayed job
// stores nothing new), never in another workspace's or another contact's chat, never once the
// widget is off; chips reach the visitor's listing; the widget's AI switch and cap are read from the
// conversation's own widget; and the agents channel check accepts 'webchat' and nothing else new.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture,
} from '@/test/tenancy/fixtures';
import { ingestWebchatMessage, listVisitorMessages, openSession } from '@/lib/webchat/ingest';
import { parsePageUrl } from '@/lib/webchat/page-url';
import { visitorTokenHash } from '@/lib/webchat/visitor-token';
import { sendWebchatFromComposer } from '@/lib/webchat/composer-send';
import { sendWebchatAiReply, WebchatAiRefusal, webchatAiReady } from './webchat-send';

const databases = fixtureDatabaseUrls();
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const page = parsePageUrl('https://shop.example.com/')!;
const LIST_KEY = 'wk_abcdefghijklmnopqrstuvwx';

let a: TenantFixture, b: TenantFixture;
interface Chat { accountId: string; widgetId: string; tokenHash: string; conversationId: string; contactId: string }

async function chat(t: TenantFixture, settings: Record<string, unknown> = { ai_replies: true }): Promise<Chat> {
  const [{ id: widgetId }] = await q<{ id: string }>(
    'INSERT INTO web_widgets(account_id,name,public_key,allowed_domains,settings) VALUES($1,$2,$3,$4,$5::jsonb) RETURNING id',
    [t.accountId, `AI ${randomUUID().slice(0, 8)}`, `wk_${randomBytes(18).toString('base64url')}`, ['shop.example.com'], JSON.stringify(settings)]);
  const w = { accountId: t.accountId, widgetId };
  const tokenHash = visitorTokenHash((await openSession({ ...w, tokenHash: null, page, referrerHost: null })).visitorToken!);
  await ingestWebchatMessage({ ...w, tokenHash, clientMessageId: randomUUID(), text: 'Do you ship?' });
  const [row] = await q<{ id: string; contact_id: string }>('SELECT id, contact_id FROM conversations WHERE web_widget_id=$1', [widgetId]);
  return { ...w, tokenHash, conversationId: row.id, contactId: row.contact_id };
}
const refusal = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => e instanceof WebchatAiRefusal ? e.code : `error:${String(e)}`);
const botRows = async (conversationId: string) => q<{ message_id: string; content_text: string; sender_type: string; ai_generated: boolean; status: string }>(
  "SELECT message_id, content_text, sender_type, ai_generated, status FROM messages WHERE conversation_id=$1 AND sender_type='bot' ORDER BY created_at", [conversationId]);

describe.skipIf(!databases)('website chat AI sender on PostgreSQL (v1.5-i)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    process.env.WEBCHAT_ENABLED = 'true';
    ({ a, b } = await createTenantPair({ label: 'webchat-ai' }));
    for (const t of [a, b]) {
      await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
        VALUES ($1, '{"web_chat":true}'::jsonb, '{}'::jsonb, 'web chat ai test', 'ops@bodhinox.test')
        ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [t.accountId]);
    }
  });

  afterAll(async () => {
    delete process.env.WEBCHAT_ENABLED;
    if (databases) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[a?.accountId, b?.accountId].filter(Boolean)]).catch(() => undefined);
      await cleanupTenants([a?.accountId, b?.accountId].filter(Boolean) as string[]);
      await closeFixture();
    }
    await disconnectDatabases();
  });

  it('stores one bot message per key, moves the preview, and a replay stores nothing new', async () => {
    const c = await chat(a);
    const input = { accountId: c.accountId, conversationId: c.conversationId, contactId: c.contactId, text: 'Yes, all over India.', key: 'ai:wc_x1' };
    expect(await sendWebchatAiReply(input)).toBe('sent');
    expect(await sendWebchatAiReply({ ...input, text: 'A second answer' })).toBe('duplicate');
    const concurrent = await Promise.all([1, 2, 3].map(() => sendWebchatAiReply({ ...input, key: 'ai:wc_x2' })));
    expect(concurrent.filter((r) => r === 'sent')).toHaveLength(1);
    const rows = await botRows(c.conversationId);
    expect(rows).toEqual([
      { message_id: 'ai:wc_x1', content_text: 'Yes, all over India.', sender_type: 'bot', ai_generated: true, status: 'sent' },
      { message_id: 'ai:wc_x2', content_text: 'Yes, all over India.', sender_type: 'bot', ai_generated: true, status: 'sent' },
    ]);
    const [conv] = await q<{ last_message_text: string }>('SELECT last_message_text FROM conversations WHERE id=$1', [c.conversationId]);
    expect(conv.last_message_text).toBe('Yes, all over India.');
  });

  it('shows chips to the visitor on the AI message only', async () => {
    const c = await chat(a);
    await sendWebchatAiReply({ accountId: c.accountId, conversationId: c.conversationId, contactId: c.contactId, text: 'Which size?', key: 'ai:wc_c1', chips: ['Small', 'Large'] });
    const listed = await listVisitorMessages({ accountId: c.accountId, widgetId: c.widgetId, tokenHash: c.tokenHash, after: null, key: LIST_KEY });
    expect(listed.map((m) => [m.from, m.text, m.chips ?? null])).toEqual([['visitor', 'Do you ship?', null], ['team', 'Which size?', ['Small', 'Large']]]);
  });

  it('never writes into another workspace, another contact or a chat whose widget is off', async () => {
    const c = await chat(a);
    const other = await chat(b);
    const base = { accountId: c.accountId, conversationId: c.conversationId, contactId: c.contactId, text: 'Hi', key: 'ai:wc_t1' };
    expect(await refusal(sendWebchatAiReply({ ...base, accountId: b.accountId }))).toBe('not_found');
    expect(await refusal(sendWebchatAiReply({ ...base, conversationId: other.conversationId }))).toBe('not_found');
    expect(await refusal(sendWebchatAiReply({ ...base, contactId: other.contactId }))).toBe('not_found');
    expect(await refusal(sendWebchatAiReply({ ...base, text: '   ' }))).toBe('invalid');
    await q('UPDATE web_widgets SET enabled=false WHERE id=$1', [c.widgetId]);
    expect(await refusal(sendWebchatAiReply(base))).toBe('widget_off');
    expect(await botRows(c.conversationId)).toEqual([]);
    expect(await botRows(other.conversationId)).toEqual([]);
  });

  it('beforeSend throwing stores nothing', async () => {
    const c = await chat(a);
    const stop = new Error('chat changed hands');
    await expect(sendWebchatAiReply({ accountId: c.accountId, conversationId: c.conversationId, contactId: c.contactId, text: 'Hi', key: 'ai:wc_b1',
      beforeSend: async () => { throw stop; } })).rejects.toBe(stop);
    expect(await botRows(c.conversationId)).toEqual([]);
  });

  it('a team reply committed after the last ownership check still stops the AI: the send re-checks under the lock', async () => {
    process.env.WEBCHAT_AI_ENABLED = 'true';
    try {
      const c = await chat(a);
      const base = { accountId: c.accountId, conversationId: c.conversationId, contactId: c.contactId, text: 'AI answer', key: 'ai:wc_r1' };
      // beforeSend passes, then a person replies from the inbox (pausing the AI) before the AI's insert.
      const result = await refusal(sendWebchatAiReply({ ...base, beforeSend: async () => {
        await sendWebchatFromComposer({ accountId: c.accountId, userId: a.users.owner.userId, conversationId: c.conversationId,
          messageType: 'text', contentText: 'A person here' }, 'https://app.example.test');
      } }));
      expect(result).toBe('stale');
      expect(await botRows(c.conversationId)).toEqual([]);
      const [conv] = await q<{ bot_paused: boolean }>('SELECT bot_paused FROM conversations WHERE id=$1', [c.conversationId]);
      expect(conv.bot_paused).toBe(true);

      // Assigned to a person, or the AI switched off for the chat: also refused under the lock.
      const assigned = await chat(a);
      await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [assigned.conversationId, a.users.owner.userId]);
      expect(await refusal(sendWebchatAiReply({ ...base, conversationId: assigned.conversationId, contactId: assigned.contactId }))).toBe('stale');
      const disabled = await chat(a);
      await q('UPDATE conversations SET ai_autoreply_disabled=true WHERE id=$1', [disabled.conversationId]);
      expect(await refusal(sendWebchatAiReply({ ...base, conversationId: disabled.conversationId, contactId: disabled.contactId }))).toBe('stale');
    } finally {
      delete process.env.WEBCHAT_AI_ENABLED;
    }
  });

  it('a widget whose AI replies were switched off during generation gets nothing', async () => {
    const c = await chat(a);
    await q(`UPDATE web_widgets SET settings='{"ai_replies":false}'::jsonb WHERE id=$1`, [c.widgetId]);
    expect(await refusal(sendWebchatAiReply({ accountId: c.accountId, conversationId: c.conversationId, contactId: c.contactId, text: 'Hi', key: 'ai:wc_o1' })))
      .toBe('widget_off');
    expect(await botRows(c.conversationId)).toEqual([]);
  });

  it('reads the AI switch and daily cap from the conversation\'s own widget', async () => {
    const on = await chat(a, { ai_replies: true, ai_daily_cap: 25 });
    expect(await webchatAiReady(on.accountId, on.conversationId)).toEqual({ widgetId: on.widgetId, dailyCap: 25 });
    const plain = await chat(a, { ai_replies: true, ai_daily_cap: 99999 });
    expect(await webchatAiReady(plain.accountId, plain.conversationId)).toEqual({ widgetId: plain.widgetId, dailyCap: 200 });
    const off = await chat(a, {});
    expect(await webchatAiReady(off.accountId, off.conversationId)).toBeNull();
    const stringy = await chat(a, { ai_replies: 'true' });
    expect(await webchatAiReady(stringy.accountId, stringy.conversationId)).toBeNull();
    expect(await webchatAiReady(b.accountId, on.conversationId)).toBeNull();
    await q('UPDATE web_widgets SET deleted_at=now() WHERE id=$1', [on.widgetId]);
    expect(await webchatAiReady(on.accountId, on.conversationId)).toBeNull();
  });

  it('migration: agents may list webchat, 1 to 4 known channels; the workspace switch defaults off', async () => {
    const insert = (channels: string[]) => q(`INSERT INTO ai_agents(account_id, name, channels) VALUES ($1, $2, $3::text[]) RETURNING id`,
      [a.accountId, `Agent ${randomUUID().slice(0, 8)}`, channels]).then(() => 'ok', (e: { code?: string }) => e.code ?? 'error');
    expect(await insert(['whatsapp', 'instagram', 'webchat'])).toBe('ok');
    expect(await insert(['webchat'])).toBe('ok');
    expect(await insert(['sms'])).toBe('23514');
    expect(await insert([])).toBe('23514');
    expect(await insert(['whatsapp', 'instagram', 'webchat', 'messenger'])).toBe('ok');
    expect(await insert(['whatsapp', 'instagram', 'webchat', 'sms'])).toBe('23514');
    expect(await insert(['whatsapp', 'instagram', 'webchat', 'messenger', 'whatsapp'])).toBe('23514');
    const [constraint] = await q<{ convalidated: boolean }>(
      "SELECT convalidated FROM pg_constraint WHERE conname='ai_agents_channels_check' AND conrelid='ai_agents'::regclass");
    expect(constraint.convalidated).toBe(true);
    const [column] = await q<{ column_default: string; is_nullable: string }>(
      "SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name='ai_configs' AND column_name='webchat_auto_reply_enabled'");
    expect(column).toEqual({ column_default: 'false', is_nullable: 'NO' });
  });
});
