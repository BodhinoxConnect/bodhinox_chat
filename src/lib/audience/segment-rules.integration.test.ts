// S7c on PostgreSQL: source, first message, lead stage and last seen as segment rules, each against two workspaces, with
// injection text as a value, and the first message of a new contact from the inbound pipeline to its deletion.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resources } from '@/lib/data/contracts';
import { disconnectDatabases } from '@/lib/db/prisma';
import { mergeContacts } from '@/lib/contacts/merge';
import { projectRealtimePayload } from '@/lib/realtime/projection';
import { ingestInboundMessage } from '@/lib/whatsapp/ingest';
import { applyCustomerRevoke } from '@/lib/whatsapp/message-revoke';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { createSegment, previewAudience } from './segments';

const q = async <T = Record<string, string>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let n = 0;
const phone = () => `9194${String(Date.now()).slice(-5)}${String(++n).padStart(3, '0')}`;
const NASTY = `'); DELETE FROM contacts; --%_\\`;

describe.skipIf(!fixtureDatabaseUrls())('source, first message, lead stage and last seen', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  const contact = async (t: TenantFixture, source: string | null = null, first: string | null = null) =>
    (await q('INSERT INTO contacts(account_id,user_id,phone,name,source,first_message_text) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
      [t.accountId, t.users.owner.userId, phone(), 'Asha', source, first]))[0].id;
  const total = async (t: TenantFixture, condition: unknown) =>
    (await previewAudience(t.users.agent.context, { filter: { conditions: [condition] } })).total;
  const all = async (t: TenantFixture) => (await q<{ n: number }>('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1', [t.accountId]))[0].n;

  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'segment-rules' })); });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('source is, is not and is empty', async () => {
    await contact(a, 'Fair'); await contact(a, 'Web'); await contact(b, 'Fair'); await contact(a, NASTY);
    const everyone = await all(a);
    expect(await total(a, { field: 'source', op: 'is', value: 'Fair' })).toBe(1);
    expect(await total(a, { field: 'source', op: 'is_not', value: 'Fair' })).toBe(everyone - 1);
    expect(await total(a, { field: 'source', op: 'is_empty' })).toBe(everyone - 3);
    expect(await total(a, { field: 'source', op: 'is', value: NASTY })).toBe(1);
    expect(await all(a)).toBe(everyone);
  });

  it('first message contains, whatever the case; wildcards are plain characters', async () => {
    await contact(a, null, 'Hello, what is the PRICE?'); await contact(b, null, 'price please'); await contact(a, null, NASTY);
    expect(await total(a, { field: 'first_message', op: 'contains', value: 'price' })).toBe(1);
    expect(await total(a, { field: 'first_message', op: 'contains', value: NASTY })).toBe(1);
    expect(await total(a, { field: 'first_message', op: 'contains', value: 'h%price' })).toBe(0);
  });

  it('lead stage in any and in none, over open deals; another workspace\'s stage is refused', async () => {
    const stage = async (t: TenantFixture) => {
      const [{ id: pipeline }] = await q('INSERT INTO pipelines(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id', [t.accountId, t.users.owner.userId, randomUUID()]);
      return { pipeline, id: (await q('INSERT INTO pipeline_stages(account_id,pipeline_id,name) VALUES($1,$2,$3) RETURNING id', [t.accountId, pipeline, 'Quote']))[0].id };
    };
    const deal = async (t: TenantFixture, s: { pipeline: string; id: string }, status: string) =>
      q('INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,title,status) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [t.accountId, t.users.owner.userId, s.pipeline, s.id, await contact(t), 'Deal', status]);
    const mine = await stage(a), theirs = await stage(b);
    await deal(a, mine, 'open'); await deal(a, mine, 'lost'); await deal(b, theirs, 'open');
    expect(await total(a, { field: 'lead_stage', op: 'in_any', stageIds: [mine.id] })).toBe(1);
    expect(await total(a, { field: 'lead_stage', op: 'in_none', stageIds: [mine.id] })).toBe(await all(a) - 1);
    await expect(total(a, { field: 'lead_stage', op: 'in_none', stageIds: [theirs.id] })).rejects.toThrow('deal stages');
    await expect(createSegment(a.users.agent.context, { name: 'Theirs', filter: { conditions: [{ field: 'lead_stage', op: 'in_any', stageIds: [theirs.id] }] } }))
      .rejects.toThrow('deal stages');
  });

  it('last seen before and after a day; a contact without a chat matches neither', async () => {
    const chat = async (t: TenantFixture, at: string) => q(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,last_message_at) VALUES($1,$2,$3,$4,$5)`,
      [t.accountId, t.users.owner.userId, await contact(t), t.whatsappConfigId, at]);
    await chat(a, '2020-03-09T12:00:00Z'); await chat(a, '2020-03-11T12:00:00Z'); await chat(b, '2020-03-09T12:00:00Z');
    expect(await total(a, { field: 'last_seen', op: 'before', value: '2020-03-10' })).toBe(1);
    const after = (day: string) => total(a, { field: 'last_seen', op: 'after', value: day });
    expect(await after('2020-03-10') - await after('2020-03-11')).toBe(1);
    expect(await total(a, { field: 'last_seen', op: 'before', value: '2020-03-10' }) + await after('2020-03-10')).toBeLessThan(await all(a));
  });

  describe('the first message of a new contact', () => {
    const textOf = async (id: string) => (await q<{ t: string | null }>('SELECT first_message_text AS t FROM contacts WHERE id=$1', [id]))[0].t;
    async function says(contactId: string, text: string | null, isNew: boolean) {
      const found = await q('SELECT id FROM conversations WHERE contact_id=$1', [contactId]);
      const conversationId = found[0]?.id ?? (await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id',
        [a.accountId, a.users.owner.userId, contactId, a.whatsappConfigId]))[0].id;
      const metaMessageId = `wamid.${randomUUID()}`;
      await ingestInboundMessage({ accountId: a.accountId, userId: a.users.owner.userId, contactId, conversationId, metaMessageId, contentType: text ? 'text' : 'image',
        contentText: text, mediaUrl: null, mediaType: null, interactiveReplyId: null, replyToMessageId: null, createdAt: new Date(),
        wasContactCreated: isNew, wasConversationCreated: isNew, whatsappConfigId: a.whatsappConfigId });
      return metaMessageId;
    }

    it('is kept once, only for a new contact, cut at 1,000 characters', async () => {
      const id = await contact(a);
      await says(id, `Zebra ${'😀'.repeat(1200)}`, true);
      expect([...(await textOf(id))!]).toHaveLength(1000);
      await says(id, 'Second', false);
      expect(await total(a, { field: 'first_message', op: 'contains', value: 'zebra' })).toBe(1);
      expect(await total(a, { field: 'first_message', op: 'contains', value: 'Second' })).toBe(0);
      const old = await contact(a);
      await says(old, 'I was here before', false);
      expect(await textOf(old)).toBeNull();
      // A picture came first: the text after it is not the first message.
      const picture = await contact(a);
      await says(picture, null, true);
      await says(picture, 'After the picture', true);
      expect(await textOf(picture)).toBeNull();
    });

    it('goes when the customer deletes the message, and moves with a merge', async () => {
      vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', 'true');
      const id = await contact(a);
      const [{ phone: from }] = await q('SELECT phone FROM contacts WHERE id=$1', [id]);
      const metaMessageId = await says(id, 'Please forget this', true);
      expect(await textOf(id)).toBe('Please forget this');
      const keep = await contact(a);
      await q("UPDATE contacts SET phone='' WHERE id=$1", [keep]);
      // A contact with work waiting in the queue is not merged.
      await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
      await mergeContacts({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' }, keep, id);
      expect(await textOf(keep)).toBe('Please forget this');
      expect(await applyCustomerRevoke({ accountId: a.accountId, whatsappConfigId: a.whatsappConfigId, originalMessageId: metaMessageId, at: new Date(),
        identity: { phone: from, waUserId: null } as never })).toBe('tombstoned');
      expect(await textOf(keep)).toBeNull();
    });

    it('may be asked about only by a member who sees every chat, and with digits only by one who sees numbers', async () => {
      const { agent, admin } = a.users;
      const ask = (value: string, user = agent) => previewAudience(user.context, { filter: { conditions: [{ field: 'first_message', op: 'contains', value }] } });
      const refused = 'Only members who can see every chat';
      await expect(ask('zebra')).resolves.toBeDefined();
      for (const visibility of ['assigned', 'assigned_or_team']) {
        await q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,$2)
          ON CONFLICT(account_id) DO UPDATE SET agent_visibility=$2`, [a.accountId, visibility]);
        await expect(ask('zebra')).rejects.toThrow(refused);
      }
      await expect(createSegment(agent.context, { name: 'Peek', filter: { conditions: [{ field: 'first_message', op: 'contains', value: 'z' }] } })).rejects.toThrow(refused);
      await expect(ask('zebra', admin)).resolves.toBeDefined();
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [a.accountId]);
      await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a.accountId, agent.userId]);
      await expect(ask('zebra')).rejects.toThrow(refused);
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a.accountId]);
      await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [a.accountId, agent.userId]);
      await expect(ask('98765')).rejects.toThrow('masked');
      await expect(ask('zebra')).resolves.toBeDefined();
      await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1 AND user_id=$2', [a.accountId, agent.userId]);
    });

    it('is never returned: not by the data route, not on the live stream', () => {
      expect(resources.contacts.read).not.toContain('first_message_text');
      expect(resources.contacts.writable).not.toContain('first_message_text');
      const row = { id: '1', name: 'Asha', first_message_text: 'secret' };
      expect(JSON.stringify(projectRealtimePayload({ table: 'contacts', old: row, new: row }))).not.toContain('secret');
    });
  });
});
