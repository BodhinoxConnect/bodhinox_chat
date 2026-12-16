// v1.2-c on a real PostgreSQL: the row triggers of 20270213300000_webhook_crm_events and the webhooks.record_event job.
// Each write path queues one job (ids only) in its own workspace, only when an active endpoint subscribed to that event;
// bulk work, merges and cascades queue nothing; the job queues each delivery once and only while the switch is on.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { createAdminClient } from '@/lib/data/admin';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { CRM_WEBHOOK_EVENTS } from './events';

interface Job { tenant: string; payload: Record<string, string | null>; run_at: Date; key: string }

describe.skipIf(!fixtureDatabaseUrls())('[v1.2-c] CRM webhook events', () => {
  let pair: TenantPair;
  let a: TenantFixture;
  let seq = 0;
  const sql = async <T = Record<string, string>>(text: string, values: unknown[] = []) => (await fixtureOwnerPool().query(text, values)).rows as T[];
  const accounts = () => [pair.a.accountId, pair.b.accountId];
  const phone = () => `9100${Date.now().toString().slice(-5)}${(seq += 1).toString().padStart(3, '0')}`;

  const endpoint = async (t: TenantFixture, events: readonly string[], more: { active?: boolean; channels?: string[] } = {}) => (await sql<{ id: string }>(
    'INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events,is_active,channels) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id::text',
    [t.accountId, t.users.owner.userId, 'https://hooks.example.com/crm', encrypt('whsec_test'), [...events], more.active ?? true, more.channels ?? ['whatsapp']]))[0].id;
  const jobs = () => sql<Job>(
    `SELECT tenant_id::text AS tenant, payload, run_at, dedupe_key AS key FROM jobs
     WHERE type='webhooks.record_event' AND tenant_id=ANY($1::uuid[]) ORDER BY created_at, dedupe_key`, [accounts()]);
  const events = async () => (await jobs()).map((job) => job.payload.event).sort();
  const clear = () => sql("DELETE FROM jobs WHERE type IN ('webhooks.record_event','webhook.delivery') AND tenant_id=ANY($1::uuid[])", [accounts()]);
  const deliveries = () => sql<{ tenant: string; endpoint: string; body: string }>(
    "SELECT tenant_id::text AS tenant, payload->>'endpointId' AS endpoint, payload->>'payload' AS body FROM jobs WHERE type='webhook.delivery' AND tenant_id=ANY($1::uuid[])", [accounts()]);
  const handle = async (job: Job) => (await import('./record-event')).handleWebhookRecordEventJob(job.tenant, job.payload);
  const asAgent = <T>(t: TenantFixture, fn: (tx: TenantTransaction) => Promise<T>) => withTenant(t.users.agent.context, fn);
  const addContact = (t: TenantFixture, name = 'New') => asAgent(t, async (tx) => (await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO contacts(account_id,user_id,phone,name) VALUES(${t.accountId}::uuid,${t.users.agent.userId}::uuid,${phone()},${name}) RETURNING id::text AS id`)[0].id);
  const addChat = (t: TenantFixture, contactId: string, agentId: string | null = null) => asAgent(t, async (tx) => (await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id)
    VALUES(${t.accountId}::uuid,${t.users.agent.userId}::uuid,${contactId}::uuid,${t.whatsappConfigId}::uuid,${agentId}::uuid) RETURNING id::text AS id`)[0].id);
  const rename = (t: TenantFixture, id: string, name: string) =>
    asAgent(t, (tx) => tx.$executeRaw`UPDATE contacts SET name=${name} WHERE account_id=${t.accountId}::uuid AND id=${id}::uuid`);
  /** Keeps two writes in one 10-second window: near its end, waits for the next one. */
  const earlyInWindow = async () => {
    const [{ left }] = await sql<{ left: number }>('SELECT (10 - extract(epoch FROM clock_timestamp())::numeric % 10)::float8 AS left');
    if (left < 4) await new Promise((resolve) => setTimeout(resolve, left * 1000 + 100));
  };

  beforeAll(async () => { pair = await createTenantPair({ label: 'whcrm' }); a = pair.a; }, 60000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) {
      await sql('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [accounts()]);
      await cleanupTenants(accounts());
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60000);
  beforeEach(async () => {
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', 'true');
    await sql('DELETE FROM webhook_endpoints WHERE account_id=ANY($1::uuid[])', [accounts()]);
    await clear();
  });

  it('queues one job with ids only for each write, from an agent session and from the worker', async () => {
    await endpoint(a, CRM_WEBHOOK_EVENTS);
    const agent = a.users.agent.userId;
    const one = async (event: string, ids: Record<string, unknown>) => {
      const found = await jobs();
      expect(found.map((job) => job.payload)).toEqual([{ event, key: expect.stringContaining(`${event}:`), ...ids }]);
      expect(found[0]).toMatchObject({ tenant: a.accountId, key: `webhook-event:${found[0].payload.key}` });
      await clear();
    };

    const contactId = await addContact(a, 'Private Name');
    await one('contact.created', { contactId });
    const { findOrCreateContact } = await import('@/lib/api/v1/contacts');
    const viaApi = await findOrCreateContact(createAdminClient({ accountId: a.accountId, role: 'owner' }), a.accountId, a.users.owner.userId,
      { phone: `+${phone()}`, name: 'Via API' }, { enforceLimit: true });
    await one('contact.created', { contactId: viaApi.id });
    const [inbound] = await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ id: string }[]>`
      INSERT INTO contacts(account_id,user_id,phone,name) VALUES(${a.accountId}::uuid,${a.users.owner.userId}::uuid,${phone()},'Inbound') RETURNING id::text AS id`,
    getWorkerPrisma());
    await one('contact.created', { contactId: inbound.id });

    await rename(a, contactId, 'Renamed');
    await one('contact.updated', { contactId });
    await asAgent(a, (tx) => tx.$executeRaw`INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES(${a.accountId}::uuid,${contactId}::uuid,${a.ids.tags}::uuid)`);
    await one('contact.tag_added', { contactId, tagId: a.ids.tags });
    await asAgent(a, (tx) => tx.$executeRaw`DELETE FROM contact_tags WHERE account_id=${a.accountId}::uuid AND contact_id=${contactId}::uuid`);
    await one('contact.tag_removed', { contactId, tagId: a.ids.tags });

    const assigned = await addChat(a, contactId, agent);
    await one('conversation.assigned', { conversationId: assigned, contactId, agentId: agent });
    const open = await addChat(a, viaApi.id);
    expect(await jobs()).toEqual([]);
    await asAgent(a, (tx) => tx.$executeRaw`UPDATE conversations SET assigned_agent_id=${agent}::uuid WHERE account_id=${a.accountId}::uuid AND id=${open}::uuid`);
    await one('conversation.assigned', { conversationId: open, contactId: viaApi.id, agentId: agent });
    await asAgent(a, (tx) => tx.$executeRaw`UPDATE conversations SET status='closed' WHERE account_id=${a.accountId}::uuid AND id=${open}::uuid`);
    await one('conversation.closed', { conversationId: open, contactId: viaApi.id });
    // The idle auto-resolve job sets lifecycle_state only; the database closes the chat from it.
    const idle = await addChat(a, inbound.id);
    await sql('INSERT INTO workspace_inbox_settings(account_id,auto_resolve_after_hours) VALUES($1,24) ON CONFLICT (account_id) DO UPDATE SET auto_resolve_after_hours=24', [a.accountId]);
    await sql("UPDATE conversations SET last_message_at=now() - interval '3 days' WHERE id=$1", [idle]);
    const { autoResolveIdle } = await import('@/lib/inbox/lifecycle');
    expect(await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => autoResolveIdle(tx, a.accountId), getWorkerPrisma())).toBe(1);
    await one('conversation.closed', { conversationId: idle, contactId: inbound.id });
    // Already closed and still assigned: no change, no event.
    await asAgent(a, (tx) => tx.$executeRaw`UPDATE conversations SET status='closed', assigned_agent_id=${agent}::uuid WHERE account_id=${a.accountId}::uuid AND id=${open}::uuid`);
    expect(await jobs()).toEqual([]);

    const [deal] = await asAgent(a, (tx) => tx.$queryRaw<{ id: string }[]>`INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,title)
      VALUES(${a.accountId}::uuid,${agent}::uuid,${a.ids.pipelines}::uuid,${a.ids.pipeline_stages}::uuid,${contactId}::uuid,'Private title') RETURNING id::text AS id`);
    await one('deal.created', { dealId: deal.id, contactId });
  }, 60000);

  it('queues nothing without an active endpoint subscribed to that event', async () => {
    await addContact(a);
    await endpoint(a, CRM_WEBHOOK_EVENTS, { active: false });
    await endpoint(a, ['message.received', 'deal.created']);
    const id = await addContact(a);
    await rename(a, id, 'Other');
    expect(await jobs()).toEqual([]);
  });

  it('never fails or queues for a write outside the app and worker roles', async () => {
    await endpoint(a, CRM_WEBHOOK_EVENTS);
    await sql('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4)', [a.accountId, a.users.owner.userId, phone(), 'Owner role']);
    expect(await jobs()).toEqual([]);
  });

  it('queues nothing for bulk work: the setting, import, bulk tags, bulk resolve and merge', async () => {
    const [first, second] = [await addContact(a, 'Bulk one'), await addContact(a, 'Bulk two')];
    const chats = [await addChat(a, first), await addChat(a, second)];
    await endpoint(a, CRM_WEBHOOK_EVENTS);
    await asAgent(a, async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bulk_action','on',true)`;
      await tx.$executeRaw`UPDATE contacts SET name='Set in bulk' WHERE account_id=${a.accountId}::uuid AND id=${first}::uuid`;
    });
    const { importContactBatch } = await import('@/lib/contacts/import');
    const [{ phone: known }] = await sql('SELECT phone FROM contacts WHERE id=$1', [first]);
    const imported = await importContactBatch(a.users.admin.context, {
      updateExisting: true,
      rows: [{ phone: phone(), name: 'Imported', tagIds: [a.ids.tags] }, { phone: known, name: 'Updated by import', tagIds: [a.ids.tags] }],
    });
    expect(imported).toMatchObject({ imported: 1, updated: 1 });

    const { bulkContactAction } = await import('@/lib/contacts/bulk');
    const [tag] = await sql<{ id: string }>("INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,'whcrm-bulk') RETURNING id::text", [a.accountId, a.users.owner.userId]);
    const [{ n }] = await sql<{ n: number }>('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1', [a.accountId]);
    for (const type of ['add_tag', 'remove_tag'])
      expect((await bulkContactAction(a.users.admin.context, { scope: {}, action: { type, tagId: tag.id }, expected: n })).changed).toBe(n);

    const { bulkConversationAction } = await import('@/lib/inbox/bulk-actions');
    const admin = { ...a.users.admin.context, userId: a.users.admin.userId };
    expect((await bulkConversationAction(admin, { action: { type: 'resolve' }, target: { ids: chats } })).changed).toBe(2);

    const { mergeContacts } = await import('@/lib/contacts/merge');
    // Two phone numbers are never merged: the second contact has none, but a tag that moves.
    await sql("UPDATE contacts SET phone='' WHERE id=$1", [second]);
    await sql('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [a.accountId, second, tag.id]);
    await mergeContacts({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' }, first, second);
    expect(await jobs()).toEqual([]);

    // One chat resolved through the same route is not bulk work.
    const single = await addChat(a, await addContact(a));
    await clear();
    await bulkConversationAction(admin, { action: { type: 'resolve' }, target: { ids: [single] } });
    expect(await events()).toEqual(['conversation.closed']);
  }, 60000);

  it('queues nothing for uploaded campaign contacts', async () => {
    await endpoint(a, CRM_WEBHOOK_EVENTS);
    const { audienceSource } = await import('@/lib/broadcasts/create-campaign');
    const number = phone();
    await asAgent(a, (tx) => audienceSource(tx, a.users.agent.context,
      { audience: { type: 'csv', csvContacts: [{ phone: number, name: 'Pasted' }] } } as Parameters<typeof audienceSource>[2]));
    expect(await sql('SELECT name FROM contacts WHERE account_id=$1 AND phone=$2', [a.accountId, number])).toEqual([{ name: 'Pasted' }]);
    expect(await jobs()).toEqual([]);
  });

  it('queues nothing for cascades, unwatched columns, or an edit in the creating transaction', async () => {
    const contactId = await addContact(a);
    const [tag] = await sql<{ id: string }>("INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,'whcrm-cascade') RETURNING id::text", [a.accountId, a.users.owner.userId]);
    await sql('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3),($1,$2,$4)', [a.accountId, contactId, tag.id, a.ids.tags]);
    await endpoint(a, CRM_WEBHOOK_EVENTS);
    await withTenant(a.users.admin.context, (tx) => tx.$executeRaw`DELETE FROM tags WHERE account_id=${a.accountId}::uuid AND id=${tag.id}::uuid`);
    expect(await sql('SELECT tag_id::text FROM contact_tags WHERE contact_id=$1', [contactId])).toEqual([{ tag_id: a.ids.tags }]);
    await asAgent(a, (tx) => tx.$executeRaw`UPDATE contacts SET city='Pune', name=name WHERE account_id=${a.accountId}::uuid AND id=${contactId}::uuid`);
    await withTenant(a.users.admin.context, (tx) => tx.$executeRaw`DELETE FROM contacts WHERE account_id=${a.accountId}::uuid AND id=${contactId}::uuid`);
    expect(await sql('SELECT id FROM contacts WHERE id=$1', [contactId])).toEqual([]);
    expect(await jobs()).toEqual([]);

    await asAgent(a, async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO contacts(account_id,user_id,phone,name)
        VALUES(${a.accountId}::uuid,${a.users.agent.userId}::uuid,${phone()},'Draft') RETURNING id::text AS id`;
      await tx.$executeRaw`UPDATE contacts SET name='Final' WHERE account_id=${a.accountId}::uuid AND id=${row.id}::uuid`;
    });
    expect(await events()).toEqual(['contact.created']);
  });

  it('merges contact.updated per contact per 10 seconds', async () => {
    const contactId = await addContact(a);
    await endpoint(a, ['contact.updated']);
    await earlyInWindow();
    await rename(a, contactId, 'One');
    const [first] = await jobs();
    const bucket = Number(first.payload.key!.split(':').at(-1));
    // More changes in the window add one job for the next window, so a change that commits late is still sent.
    await rename(a, contactId, 'Two');
    await rename(a, contactId, 'Three');
    const windows = async () => (await jobs()).map((job) => [Number(job.payload.key!.split(':').at(-1)), job.run_at.getTime()]).sort((x, y) => x[0] - y[0]);
    const expected = [[bucket, (bucket + 1) * 10_000], [bucket + 1, (bucket + 2) * 10_000]];
    expect(await windows()).toEqual(expected);
    await new Promise((resolve) => setTimeout(resolve, 20_000));
    await rename(a, contactId, 'Four');
    expect(await windows()).toHaveLength(3);
  }, 60000);

  it('keeps workspaces apart', async () => {
    await endpoint(pair.b, CRM_WEBHOOK_EVENTS);
    await addContact(a);
    expect(await jobs()).toEqual([]);
    const own = await endpoint(a, CRM_WEBHOOK_EVENTS);
    const contactId = await addContact(a, 'Tenant A');
    const found = await jobs();
    expect(found.map((job) => job.tenant)).toEqual([a.accountId]);
    await handle(found[0]);
    const sent = await deliveries();
    expect(sent.map((row) => [row.tenant, row.endpoint])).toEqual([[a.accountId, own]]);
    expect(JSON.parse(sent[0].body)).toMatchObject({
      event: 'contact.created', account_id: a.accountId, data: { contact_id: contactId, contact: { id: contactId, name: 'Tenant A' } },
    });
    // The same ids run for workspace B describe nothing there.
    await clear();
    await handle({ ...found[0], tenant: pair.b.accountId });
    expect(await deliveries()).toEqual([]);
  });

  it('delivers once however often the job runs, and nothing while the switch is off', async () => {
    await endpoint(a, CRM_WEBHOOK_EVENTS);
    await addContact(a);
    const [job] = await jobs();
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', '');
    await handle(job);
    expect(await deliveries()).toEqual([]);
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', 'true');
    await handle(job);
    await handle(job);
    expect(await deliveries()).toHaveLength(1);
  });

  it('sends real tag, chat and deal payloads without message text', async () => {
    const contactId = await addContact(a);
    const chat = await addChat(a, contactId);
    await sql("UPDATE conversations SET last_message_text='PRIVATE WORDS' WHERE id=$1", [chat]);
    await endpoint(a, CRM_WEBHOOK_EVENTS);
    const agent = a.users.agent.userId;
    await asAgent(a, async (tx) => {
      await tx.$executeRaw`INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES(${a.accountId}::uuid,${contactId}::uuid,${a.ids.tags}::uuid)`;
      await tx.$executeRaw`UPDATE conversations SET assigned_agent_id=${agent}::uuid, status='closed' WHERE account_id=${a.accountId}::uuid AND id=${chat}::uuid`;
      await tx.$executeRaw`INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,title,value)
        VALUES(${a.accountId}::uuid,${agent}::uuid,${a.ids.pipelines}::uuid,${a.ids.pipeline_stages}::uuid,${contactId}::uuid,'Big order',1200.5)`;
    });
    for (const job of await jobs()) await handle(job);
    const bodies = (await deliveries()).map((row) => JSON.parse(row.body)).sort((x, y) => x.event.localeCompare(y.event));
    expect(bodies.map((body) => [body.event, body.channel])).toEqual([
      ['contact.tag_added', undefined], ['conversation.assigned', 'whatsapp'], ['conversation.closed', 'whatsapp'], ['deal.created', undefined]]);
    expect(bodies[0].data).toMatchObject({ contact_id: contactId, tag: { id: a.ids.tags, name: 'whcrm-tag-a' }, contact: { tags: [{ id: a.ids.tags }] } });
    expect(bodies[1].data).toEqual({ conversation_id: chat, contact_id: contactId, assigned_to_user_id: agent, status: 'closed' });
    expect(bodies[2].data).toEqual({ conversation_id: chat, contact_id: contactId, assigned_to_user_id: agent, closed_at: expect.any(String) });
    expect(bodies[3].data).toMatchObject({ title: 'Big order', value: 1200.5, stage_name: 'Stage', contact_id: contactId });
    expect(JSON.stringify(bodies)).not.toContain('PRIVATE WORDS');
  });

  it('respects the channels of an endpoint', async () => {
    const [account] = await sql<{ id: string }>(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
       VALUES($1,$2,'shop',$3,ARRAY['instagram_business_basic','instagram_business_manage_messages'],$4) RETURNING id::text`,
      [a.accountId, `178${Date.now()}`.slice(0, 17), encrypt('test-only-ig-token'), a.users.owner.userId]);
    const contactId = await addContact(a);
    const [chat] = await sql<{ id: string }>("INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id::text",
      [a.accountId, a.users.owner.userId, contactId, account.id]);
    await endpoint(a, CRM_WEBHOOK_EVENTS);
    const both = await endpoint(a, CRM_WEBHOOK_EVENTS, { channels: ['whatsapp', 'instagram'] });
    await asAgent(a, (tx) => tx.$executeRaw`UPDATE conversations SET assigned_agent_id=${a.users.agent.userId}::uuid WHERE account_id=${a.accountId}::uuid AND id=${chat.id}::uuid`);
    const [job] = await jobs();
    await handle(job);
    expect((await deliveries()).map((row) => row.endpoint)).toEqual([both]);
  });

  it('delivers nothing, without failing, when the contact was deleted first', async () => {
    await endpoint(a, CRM_WEBHOOK_EVENTS);
    const contactId = await addContact(a);
    const [job] = await jobs();
    await sql('DELETE FROM contacts WHERE id=$1', [contactId]);
    await handle(job);
    expect(await deliveries()).toEqual([]);
  });
});
