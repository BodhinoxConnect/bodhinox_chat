// Data retention on PostgreSQL with the constrained roles (audit finding 39): the
// closed-workspace purge (flag off = dry run; on = audit row, retained invoices, cascade),
// per-contact erasure and the hourly retention sweep. Every case keeps a second
// workspace with the same kind of data and proves it is untouched.
import { randomInt, randomUUID } from 'node:crypto';
import pg from 'pg';
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { requestContactErasure, runContactErasure } from './contact-erasure';
import { runWorkspacePurge, runWorkspacePurgeStorage } from './workspace-purge';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), C = randomUUID(), D = randomUUID();
const ownerA = randomUUID(), ownerB = randomUUID(), ownerC = randomUUID();
const users = [ownerA, ownerB, ownerC];
const ON = { WORKSPACE_PURGE_ENABLED: 'true' };
const PHONE = `9190${randomInt(10_000_000, 99_999_999)}`;
const pnA = `71${randomInt(1e9, 9e9)}`, pnB = `72${randomInt(1e9, 9e9)}`, pnShared = `73${randomInt(1e9, 9e9)}`;
let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const count = async (sql: string, params: unknown[]) => Number((await q(sql, params)).rows[0].n);
const invoiceNumber = () => `RT/2026-27/${randomInt(100_000_000, 999_999_999)}`;

async function workspace(id: string, owner: string, name: string) {
  await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,$2,$3)", [id, name, owner]);
  await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owner]);
}

async function seedContact(account: string, owner: string, pn: string) {
  const contact = (await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Erase Me',$3) RETURNING id", [account, owner, PHONE])).rows[0].id as string;
  const conversation = (await q('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id', [account, owner, contact])).rows[0].id as string;
  const key = `account-${account}/inbound/1234-photo.jpg`;
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,media_url) VALUES($1,$2,'customer','image','private text',$3)",
    [account, conversation, `/api/media/object?${new URLSearchParams({ bucket: 'chat-media', key })}`]);
  await q("INSERT INTO media_objects(account_id,object_key,bucket,content_type,byte_size) VALUES($1,$2,'chat-media','image/jpeg',10)", [account, key]);
  const hook = (await q(`INSERT INTO incoming_hooks(account_id,name,token_hash,token_prefix,action,mapping)
    VALUES($1,'Leads',$2,'bhk_abcdefgh','save_contact','{"phone":"p"}') RETURNING id`, [account, `${randomUUID()}${randomUUID()}`.replaceAll('-', '')])).rows[0].id;
  await q(`INSERT INTO incoming_hook_receipts(account_id,hook_id,dedupe_key,contact_id,fields,status)
    VALUES($1,$2,'r:erase',$3,$4::jsonb,'needs_review')`, [account, hook, contact, JSON.stringify({ phone: PHONE, name: 'Erase Me' })]);
  const broadcast = (await q("INSERT INTO broadcasts(account_id,user_id,name,template_name,status) VALUES($1,$2,'Promo','promo','sent') RETURNING id", [account, owner])).rows[0].id;
  await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,template_params,error_message)
    VALUES($1,$2,$3,'failed','{"name":"Erase Me"}'::jsonb,'bad number')`, [account, broadcast, contact]);
  await q("INSERT INTO notifications(account_id,user_id,contact_id,type,title,body) VALUES($1,$2,$3,'mention','Erase Me wrote','private text')", [account, owner, contact]);
  await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'unused','disconnected')", [account, owner, pn]);
  const receipt = (await q("INSERT INTO webhook_receipts(provider,dedupe_key,payload,status) VALUES('meta',$1,$2::jsonb,'processed') RETURNING id", [randomUUID(),
    JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: pn }, contacts: [{ wa_id: PHONE }], messages: [{ from: PHONE, text: { body: 'private text' } }] } }] }] })])).rows[0].id as string;
  const delivery = (await q("INSERT INTO jobs(type,tenant_id,payload,status) VALUES('webhook.delivery',$1,$2::jsonb,'done') RETURNING id",
    [account, JSON.stringify({ payload: JSON.stringify({ data: { contact_id: contact, phone: PHONE, text: 'private text' } }) })])).rows[0].id as string;
  return { contact, conversation, key, receipt, delivery };
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('[SEC-01][BIL-03] Data retention on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const worker = await getWorkerPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (worker[0].role !== 'bodhinox_worker') throw new Error('Requires constrained test worker credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Retention', 'unused' FROM unnest($1::uuid[]) x", [users]);
  }, 60_000);

  beforeEach(() => {
    // No object storage in this suite: storage clean-up reports "not cleared" instead of calling S3.
    for (const name of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) delete process.env[name];
  });

  afterAll(async () => {
    if (!db) return;
    const accounts = [A, B, C, D];
    await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [accounts]);
    await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accounts]);
    await q('DELETE FROM workspace_purges WHERE account_id = ANY($1::uuid[])', [accounts]);
    await q('DELETE FROM purged_invoices WHERE account_id = ANY($1::uuid[])', [accounts]);
    await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
    await db.end();
    await disconnectDatabases();
  }, 60_000);

  it('empties the send records of an erased contact, keeps their state, and sends nothing a second time', async () => {
    const S1 = randomUUID(), S2 = randomUUID();
    await workspace(S1, ownerA, 'Send records');
    await workspace(S2, ownerB, 'Send records, other workspace');
    try {
      // One contact with a flow run, a rule log and a campaign row, and every kind of record that names it.
      const seed = async (account: string, owner: string, phone: string) => {
        const one = async (sql: string, params: unknown[]) => (await q(sql, params)).rows[0].id as string;
        const contact = await one("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha Rao',$3) RETURNING id", [account, owner, phone]);
        const chat = await one('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id', [account, owner, contact]);
        const inbound = `wamid.in-${randomUUID()}`, outbound = `wamid.out-${randomUUID()}`;
        for (const [sender, mid] of [['customer', inbound], ['bot', outbound]])
          await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,$3,'text','x',$4)", [account, chat, sender, mid]);
        const flow = await one("INSERT INTO flows(account_id,user_id,name,trigger_type,status) VALUES($1,$2,'Lead','keyword','active') RETURNING id", [account, owner]);
        const flowRun = await one("INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,status,current_node_key) VALUES($1,$2,$3,$4,'completed','end') RETURNING id",
          [account, flow, owner, contact]);
        const rows: [string, string, unknown][] = [
          [`ai-goal-extract:${flowRun}:wamid.old`, 'accepted', { values: { name: 'Asha Rao', company: 'Rao Foods' }, refused: false }],
          [`ai-goal-extract:conv:${chat}:wamid.old`, 'accepted', { values: { name: 'Asha Rao' }, refused: false }],
          [`flow-ai:${flowRun}:${inbound}:generation`, 'accepted', { kind: 'answer', text: 'Hello Asha Rao' }],
          [`flow-api:${flowRun}:api:0:0`, 'unknown', null],
          [`flow-api:${flowRun}:api:1:0`, 'dispatching', null],
          [`crm:${randomUUID()}:${contact}:contact_push`, 'failed', null],
          [`ai-reply:${inbound}`, 'accepted', { whatsapp_message_id: 'wamid.unlinked' }],
          [`order:${randomUUID()}:confirmation`, 'accepted', { whatsapp_message_id: outbound }],
          [`api_send:${randomUUID()}`, 'accepted', { fingerprint: 'f', sent: { conversation_id: chat, message_id: 'm' } }],
        ];
        for (const [key, status, result] of rows)
          await q('INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1,$2,$3,$4::jsonb)', [account, `${account}:${key}`, status, result && JSON.stringify(result)]);
        return { contact, flowRun, keys: rows.map(([key]) => key) };
      };
      const gone = await seed(S1, ownerA, PHONE), kept = await seed(S1, ownerA, `${PHONE}7`), other = await seed(S2, ownerB, PHONE);
      const records = async (account: string, keys: string[]) => (await q(`SELECT substr(idempotency_key, 38) AS key, status, result FROM outbound_intents
        WHERE account_id=$1 AND substr(idempotency_key, 38) = ANY($2::text[]) ORDER BY array_position($2::text[], substr(idempotency_key, 38))`, [account, keys])).rows;
      const [before, keptBefore, otherBefore] = [await records(S1, gone.keys), await records(S1, kept.keys), await records(S2, other.keys)];

      // A send still open while the contact is erased: it finishes, and what it learned is not stored.
      const openKey = `flow-ai:${gone.flowRun}:wamid.open:generation`;
      let counts: Awaited<ReturnType<typeof runContactErasure>> = null;
      expect(await dispatchOnce(S1, openKey, async () => {
        counts = await runContactErasure(S1, { contactId: gone.contact });
        return { text: 'Hello Asha Rao' };
      })).toEqual({ text: 'Hello Asha Rao' });
      expect(counts).toMatchObject({ contacts: 1, sendRecords: 8 });
      expect((await records(S1, [openKey]))[0]).toMatchObject({ status: 'accepted', result: {} });

      // Every row is still there with its key and state; only the results are empty.
      expect(await records(S1, gone.keys)).toEqual(before.map((r) => ({ ...r, result: r.result || r.status === 'dispatching' ? {} : null })));
      expect(await records(S1, kept.keys)).toEqual(keptBefore);
      expect(await records(S2, other.keys)).toEqual(otherBefore);
      // Nothing is sent again: an accepted record answers with its empty result, an unclear one still refuses.
      let sends = 0;
      const send = async () => { sends += 1; return { again: true }; };
      for (const row of before) {
        const again = dispatchOnce(S1, row.key, send);
        if (row.status === 'accepted') expect(await again).toEqual({});
        else await expect(again).rejects.toBeInstanceOf(UncertainDispatchError);
      }
      expect(sends).toBe(0);
    } finally {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[S1, S2]]);
    }
  });

  it('erases one contact everywhere in its workspace and leaves the same number in another workspace alone', async () => {
    await workspace(A, ownerA, 'Retention A');
    await workspace(B, ownerB, 'Retention B');
    const a = await seedContact(A, ownerA, pnA);
    const b = await seedContact(B, ownerB, pnB);
    // A number A once held (row kept, disconnected) and B now holds: its receipts are not A's to erase.
    await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'','disconnected')", [A, ownerA, pnShared]);
    await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'unused','connected')", [B, ownerB, pnShared]);
    const sharedReceipt = (await q("INSERT INTO webhook_receipts(provider,dedupe_key,payload,status) VALUES('meta',$1,$2::jsonb,'processed') RETURNING id", [randomUUID(),
      JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: pnShared }, messages: [{ from: PHONE, text: { body: 'B text' } }] } }] }] })])).rows[0].id as string;
    // Pending deliveries: one about the erased contact (cancelled), one about another number that
    // contains the erased number's digits (kept: it is sent as queued).
    const pendingOwn = (await q("INSERT INTO jobs(type,tenant_id,payload) VALUES('webhook.delivery',$1,$2::jsonb) RETURNING id",
      [A, JSON.stringify({ payload: JSON.stringify({ data: { contact_id: a.contact } }) })])).rows[0].id as string;
    const pendingOther = (await q("INSERT INTO jobs(type,tenant_id,payload) VALUES('webhook.delivery',$1,$2::jsonb) RETURNING id",
      [A, JSON.stringify({ payload: JSON.stringify({ data: { phone: `${PHONE}9` } }) })])).rows[0].id as string;

    // The app role audits and queues the request; another workspace's contact is not found.
    const actor = { accountId: A, userId: ownerA, role: 'owner' as const };
    await expect(requestContactErasure(actor, b.contact)).rejects.toMatchObject({ code: 'not_found' });
    await requestContactErasure(actor, a.contact);
    const job = (await q("SELECT id, payload FROM jobs WHERE tenant_id=$1 AND type='contact.erase'", [A])).rows;
    expect(job).toEqual([{ id: expect.any(String), payload: { contactId: a.contact, requestedBy: ownerA } }]);
    expect(await count("SELECT count(*) AS n FROM audit_logs WHERE account_id=$1 AND action='contact.erasure_requested' AND resource_id=$2", [A, a.contact])).toBe(1);

    const counts = await runContactErasure(A, job[0].payload, job[0].id);
    expect(counts).toMatchObject({ contacts: 1, mediaFiles: 1, webhookReceipts: 1, jobPayloads: 2, campaignRecipients: 1, notifications: 1 });
    expect(await count('SELECT count(*) AS n FROM contacts WHERE id=$1', [a.contact])).toBe(0);
    expect(await count('SELECT count(*) AS n FROM messages WHERE conversation_id=$1', [a.conversation])).toBe(0);
    expect(await count('SELECT count(*) AS n FROM media_objects WHERE account_id=$1 AND object_key=$2', [A, a.key])).toBe(0);
    expect((await q('SELECT template_params, error_message FROM broadcast_recipients WHERE account_id=$1', [A])).rows)
      .toEqual([{ template_params: null, error_message: null }]);
    expect(await count('SELECT count(*) AS n FROM notifications WHERE account_id=$1', [A])).toBe(0);
    expect(await count('SELECT count(*) AS n FROM webhook_receipts WHERE id=$1', [a.receipt])).toBe(0);
    expect((await q('SELECT payload FROM jobs WHERE id=$1', [a.delivery])).rows[0].payload).toEqual({});
    expect(await count(`SELECT count(*) AS n FROM outbox_events WHERE account_id=$1 AND payload::text LIKE '%' || $2 || '%'`, [A, a.contact])).toBe(0);
    expect((await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='contact.erased'", [A])).rows[0].metadata).toMatchObject({ contacts: 1 });
    const hookFields = async (account: string) => (await q("SELECT fields, contact_id FROM incoming_hook_receipts WHERE account_id=$1 AND dedupe_key='r:erase'", [account])).rows;
    expect(await hookFields(A)).toEqual([{ fields: null, contact_id: null }]);
    expect(await hookFields(B)).toEqual([{ fields: { phone: PHONE, name: 'Erase Me' }, contact_id: b.contact }]);
    expect(await count('SELECT count(*) AS n FROM webhook_receipts WHERE id=$1', [sharedReceipt])).toBe(1);
    expect(await count('SELECT count(*) AS n FROM jobs WHERE id=$1', [pendingOwn])).toBe(0);
    expect(await count('SELECT count(*) AS n FROM jobs WHERE id=$1', [pendingOther])).toBe(1);
    await q('DELETE FROM jobs WHERE id=$1', [pendingOther]);
    // Running again (a retried job) is a no-op.
    expect(await runContactErasure(A, job[0].payload, job[0].id)).toBeNull();

    // Workspace B, with the same customer number, is untouched.
    expect(await count('SELECT count(*) AS n FROM contacts WHERE id=$1', [b.contact])).toBe(1);
    expect(await count('SELECT count(*) AS n FROM messages WHERE conversation_id=$1', [b.conversation])).toBe(1);
    expect(await count('SELECT count(*) AS n FROM media_objects WHERE account_id=$1', [B])).toBe(1);
    expect(await count('SELECT count(*) AS n FROM webhook_receipts WHERE id=$1', [b.receipt])).toBe(1);
    expect((await q('SELECT payload FROM jobs WHERE id=$1', [b.delivery])).rows[0].payload).not.toEqual({});
    expect((await q('SELECT template_params FROM broadcast_recipients WHERE account_id=$1', [B])).rows[0].template_params).toEqual({ name: 'Erase Me' });
    expect(await count('SELECT count(*) AS n FROM notifications WHERE account_id=$1', [B])).toBe(1);
  });

  it('purges only a due workspace: a dry run while off, then audit row, kept invoices and cascade when on', async () => {
    await workspace(C, ownerC, 'Retention C');
    const contactC = (await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'C contact','14155550123') RETURNING id", [C, ownerC])).rows[0].id as string;
    // An AI call linked to a contact must not stop the purge.
    await q(`INSERT INTO voice_calls(account_id,channel,direction,status,contact_id,livekit_call_id,max_call_seconds,ended_at)
      VALUES($1,'pstn','inbound','missed',$2,'SCL_retention',300,now())`, [C, contactC]);
    // ca2-a: nor its summary and captured fields.
    await q(`INSERT INTO voice_call_summaries(account_id,call_id,summary,outcome,sentiment) SELECT account_id,id,'words','other','neutral' FROM voice_calls WHERE account_id=$1`, [C]);
    await q(`INSERT INTO voice_captured_fields(account_id,call_id,field,proposed_value,confidence,turns,quote) SELECT account_id,id,'city','Pune',0.9,'{0}','Pune' FROM voice_calls WHERE account_id=$1`, [C]);
    // ca2-b: nor what its agent did.
    await q(`INSERT INTO voice_action_runs(account_id,call_id,step,action,state,code) SELECT account_id,id,'s1','create_task','done','created' FROM voice_calls WHERE account_id=$1`, [C]);
    // ca3-c: nor a request to phone somebody, in any state, with the call it points at.
    await q("INSERT INTO voice_lines(account_id,label,phone_number) VALUES($1,'Purge',$2)", [C, `9180${randomInt(10_000_000, 99_999_999)}`]);
    await q(`INSERT INTO voice_call_requests(account_id,contact_id,line_id,purpose,state,phone_number,call_id,ended_at)
      SELECT c.account_id, c.contact_id, l.id, 'service', s.state, s.phone, c.id, CASE WHEN s.state IN ('done','cancelled') THEN now() END
      FROM voice_calls c JOIN voice_lines l ON l.account_id=c.account_id
      CROSS JOIN (VALUES ('waiting',NULL),('calling','14155550123'),('unclear','14155550124'),('done',NULL),('cancelled',NULL)) s(state,phone) WHERE c.account_id=$1`, [C]);
    expect(await count('SELECT count(*) AS n FROM voice_call_requests WHERE account_id=$1', [C])).toBe(5);
    await q("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now()-interval '31 days',now()-interval '1 day')", [C]);
    // B is closing too, but its grace period has not ended.
    await q("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now(),now()+interval '30 days')", [B]);
    const invoiceC = invoiceNumber(), invoiceB = invoiceNumber();
    await withTenant({ accountId: C, role: 'owner' }, (tx) => tx.$executeRaw`INSERT INTO invoices(number,subtotal_minor,total_minor) VALUES(${invoiceC},100,100)`, getWorkerPrisma());
    await withTenant({ accountId: B, role: 'owner' }, (tx) => tx.$executeRaw`INSERT INTO invoices(number,subtotal_minor,total_minor) VALUES(${invoiceB},100,100)`, getWorkerPrisma());

    // The function only acts on the workspace named by the caller's tenant scope.
    const mismatch = await withTenant({ accountId: B, role: 'owner' }, (tx) => tx.$queryRaw<{ reason: string }[]>`
      SELECT crm_workspace_purge_finish(${C}::uuid, '{}'::jsonb, 0) AS reason`, getWorkerPrisma());
    expect(mismatch[0].reason).toBe('scope_mismatch');
    // The app role cannot call it at all.
    await expect(withTenant({ accountId: C, role: 'owner' }, (tx) => tx.$queryRaw`SELECT crm_workspace_purge_finish(${C}::uuid, '{}'::jsonb, 0)`, getPrisma()))
      .rejects.toThrow();

    // Flag off: counts only.
    const dry = await runWorkspacePurge(C, {});
    expect(dry).toMatchObject({ state: 'dry_run', reason: null, counts: { contacts: 1, invoices: 1 } });
    expect(await count('SELECT count(*) AS n FROM accounts WHERE id=$1', [C])).toBe(1);
    expect(await count('SELECT count(*) AS n FROM workspace_purges WHERE account_id=$1', [C])).toBe(0);

    // Not due: refused, nothing deleted.
    expect(await runWorkspacePurge(B, ON)).toEqual({ state: 'skipped', reason: 'not_due' });
    expect(await count('SELECT count(*) AS n FROM accounts WHERE id=$1', [B])).toBe(1);

    const purged = await runWorkspacePurge(C, ON);
    expect(purged).toMatchObject({ state: 'purged', invoicesRetained: 1, storageCleared: false, counts: { contacts: 1 } });
    expect(await count('SELECT count(*) AS n FROM accounts WHERE id=$1', [C])).toBe(0);
    expect(await count('SELECT count(*) AS n FROM contacts WHERE account_id=$1', [C])).toBe(0);
    for (const table of ['voice_calls', 'voice_call_summaries', 'voice_captured_fields', 'voice_action_runs', 'voice_call_requests'])
      expect(await count(`SELECT count(*) AS n FROM ${table} WHERE account_id=$1`, [C])).toBe(0);
    expect(await count('SELECT count(*) AS n FROM account_lifecycle WHERE account_id=$1', [C])).toBe(0);
    expect((await q('SELECT counts, invoices_retained, storage_cleared_at FROM workspace_purges WHERE account_id=$1', [C])).rows)
      .toEqual([{ counts: expect.objectContaining({ contacts: 1 }), invoices_retained: 1, storage_cleared_at: null }]);
    expect((await q('SELECT number FROM purged_invoices WHERE account_id=$1', [C])).rows).toEqual([{ number: invoiceC }]);
    // Listed again for storage clean-up (as purged), never as due.
    expect((await q('SELECT purged FROM crm_accounts_due_for_purge() WHERE account_id=$1', [C])).rows).toEqual([{ purged: true }]);

    // Workspace B is untouched: its row, lifecycle, invoice and contact remain.
    expect(await count('SELECT count(*) AS n FROM accounts WHERE id=$1', [B])).toBe(1);
    expect(await count('SELECT count(*) AS n FROM invoices WHERE account_id=$1 AND number=$2', [B, invoiceB])).toBe(1);
    expect(await count('SELECT count(*) AS n FROM contacts WHERE account_id=$1', [B])).toBe(1);
    expect(await count('SELECT count(*) AS n FROM purged_invoices WHERE account_id=$1', [B])).toBe(0);
  });

  it('removes a file that arrives after the purge, through an upload address given out before it, and only then marks storage as cleared', async () => {
    await workspace(D, ownerC, 'Retention D');
    await q("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now(),now())", [D]);
    Object.assign(process.env, { S3_ENDPOINT: 'http://127.0.0.1:1', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test' });
    const files = new Set([`${D}/voice/first.ogg`, `${B}/voice/kept.ogg`]);
    const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown) => {
      if (command instanceof ListObjectsV2Command) return { Contents: [...files].filter((Key) => Key.startsWith(command.input.Prefix!)).map((Key) => ({ Key })) };
      if (command instanceof DeleteObjectsCommand) { for (const { Key } of command.input.Delete!.Objects!) files.delete(Key!); return {}; }
      throw new Error('Unexpected storage call');
    }) as never);
    const due = async () => (await q('SELECT purged FROM crm_accounts_due_for_purge() WHERE account_id=$1', [D])).rows;
    try {
      // The files go at once, but the daily job must look again.
      expect(await runWorkspacePurge(D, ON)).toMatchObject({ state: 'purged', storageCleared: false });
      expect([...files]).toEqual([`${B}/voice/kept.ogg`]);
      files.add(`${D}/voice/late.ogg`);
      expect(await due()).toEqual([{ purged: true }]);
      await q("UPDATE workspace_purges SET purged_at=now()-interval '59 minutes' WHERE account_id=$1", [D]);
      await runWorkspacePurgeStorage({ accountId: D });
      expect(await due()).toEqual([{ purged: true }]);
      files.add(`${D}/voice/later.ogg`);
      await q("UPDATE workspace_purges SET purged_at=now()-interval '61 minutes' WHERE account_id=$1", [D]);
      await runWorkspacePurgeStorage({ accountId: D });
      expect([...files]).toEqual([`${B}/voice/kept.ogg`]);
      expect(await due()).toEqual([]);
    } finally {
      send.mockRestore();
    }
  });

  it('sweeps only finished jobs, processed receipts and old realtime events, in every workspace', async () => {
    const job = async (tenant: string | null, status: string, days: number) => (await q(
      "INSERT INTO jobs(type,tenant_id,payload,status,updated_at) VALUES('webhook.delivery',$1,'{}'::jsonb,$2,now()-make_interval(days=>$3)) RETURNING id",
      [tenant, status, days])).rows[0].id as string;
    const oldDoneA = await job(A, 'done', 31), oldDoneB = await job(B, 'done', 31), recentDone = await job(A, 'done', 2);
    const oldFailed = await job(B, 'failed', 91), recentFailed = await job(B, 'failed', 31), oldPending = await job(A, 'pending', 60);
    const receipt = async (status: string, days: number) => (await q(
      "INSERT INTO webhook_receipts(provider,dedupe_key,payload,status,created_at) VALUES('meta',$1,'{}'::jsonb,$2,now()-make_interval(days=>$3)) RETURNING id",
      [randomUUID(), status, days])).rows[0].id as string;
    const oldProcessed = await receipt('processed', 31), oldPendingReceipt = await receipt('pending', 31), recentProcessed = await receipt('processed', 1);
    const event = async (account: string, days: number) => (await q(
      "INSERT INTO outbox_events(account_id,event_type,payload,created_at) VALUES($1,'contacts.UPDATE','{}'::jsonb,now()-make_interval(days=>$2)) RETURNING id",
      [account, days])).rows[0].id as string;
    const oldA = await event(A, 8), oldB = await event(B, 8), recentB = await event(B, 1);

    await runDataRetentionSweep();
    const left = async (table: string, ids: string[]) => (await q(`SELECT id::text FROM ${table} WHERE id = ANY($1::uuid[])`, [ids])).rows.map((r) => r.id).sort();
    expect(await left('jobs', [oldDoneA, oldDoneB, recentDone, oldFailed, recentFailed, oldPending])).toEqual([recentDone, recentFailed, oldPending].sort());
    expect(await left('webhook_receipts', [oldProcessed, oldPendingReceipt, recentProcessed])).toEqual([oldPendingReceipt, recentProcessed].sort());
    expect(await left('outbox_events', [oldA, oldB, recentB])).toEqual([recentB]);
  });

  it('prunes final send records, old events, scheduler jobs, expired sessions and spent limits; never uncertain sends', async () => {
    const left = async (table: string, ids: string[]) => (await q(`SELECT id::text FROM ${table} WHERE id = ANY($1::uuid[])`, [ids])).rows.map((r) => r.id).sort();
    const job = async (type: string, days: number) => (await q(
      "INSERT INTO jobs(type,tenant_id,payload,status,updated_at) VALUES($1,$2,'{}'::jsonb,'done',now()-make_interval(days=>$3)) RETURNING id",
      [type, A, days])).rows[0].id as string;
    const oldSchedule = await job('automation.schedule', 3), oldPush = await job('inbox.notification_push', 3);
    const recentSchedule = await job('automation.schedule', 1), otherDone = await job('webhook.delivery', 3);
    const intent = async (account: string, status: string, days: number) => (await q(
      "INSERT INTO outbound_intents(account_id,idempotency_key,status,updated_at) VALUES($1,$2,$3,now()-make_interval(days=>$4)) RETURNING id",
      [account, `retention:${randomUUID()}`, status, days])).rows[0].id as string;
    const acceptedA = await intent(A, 'accepted', 31), failedB = await intent(B, 'failed', 31), recentAccepted = await intent(A, 'accepted', 5);
    const unknown = await intent(A, 'unknown', 90), dispatching = await intent(B, 'dispatching', 90), pending = await intent(A, 'pending', 90);
    const domainEvent = async (account: string, days: number) => (await q(
      "INSERT INTO domain_events(account_id,type,subject_kind,subject_id,occurred_at) VALUES($1,'order.created','order',$2,now()-make_interval(days=>$3)) RETURNING id",
      [account, randomUUID(), days])).rows[0].id as string;
    const oldEventA = await domainEvent(A, 401), oldEventB = await domainEvent(B, 401), keptEvent = await domainEvent(B, 30);
    const session = async (hours: number) => (await q(
      "INSERT INTO auth_sessions(user_id,account_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+make_interval(hours=>$4)) RETURNING id",
      [ownerA, A, 'a'.repeat(64), hours])).rows[0].id as string;
    const expiredSession = await session(-1), liveSession = await session(24);
    const spentKey = `retention-spent-${randomUUID()}`, liveKey = `retention-live-${randomUUID()}`;
    await q("INSERT INTO auth_rate_limits(key,attempts,reset_at) VALUES($1,3,now()-interval '1 minute'),($2,3,now()+interval '1 minute')", [spentKey, liveKey]);

    const result = await runDataRetentionSweep();
    expect(result.scheduleJobs).toBeGreaterThanOrEqual(2);
    expect(await left('jobs', [oldSchedule, oldPush, recentSchedule, otherDone])).toEqual([recentSchedule, otherDone].sort());
    // Uncertain sends ('unknown', 'dispatching') and 'pending' survive however old they are.
    expect(await left('outbound_intents', [acceptedA, failedB, recentAccepted, unknown, dispatching, pending]))
      .toEqual([recentAccepted, unknown, dispatching, pending].sort());
    expect(await left('domain_events', [oldEventA, oldEventB, keptEvent])).toEqual([keptEvent]);
    expect(await left('auth_sessions', [expiredSession, liveSession])).toEqual([liveSession]);
    expect((await q('SELECT key FROM auth_rate_limits WHERE key = ANY($1::text[])', [[spentKey, liveKey]])).rows).toEqual([{ key: liveKey }]);
    await q('DELETE FROM auth_rate_limits WHERE key=$1', [liveKey]);
    await q('DELETE FROM auth_sessions WHERE id=$1', [liveSession]);
  });

  it('deletes incoming webhook receipts after 30 days and clears kept values after 7 (v1.2-d)', async () => {
    const hook = async (account: string) => (await q(`INSERT INTO incoming_hooks(account_id,name,token_hash,token_prefix,action,mapping)
      VALUES($1,'Leads',$2,'bhk_abcdefgh','save_contact','{"phone":"p"}') RETURNING id`, [account, `${randomUUID()}${randomUUID()}`.replaceAll('-', '')])).rows[0].id as string;
    const hookA = await hook(A), hookB = await hook(B);
    const receipt = async (account: string, hookId: string, days: number) => (await q(`INSERT INTO incoming_hook_receipts(account_id,hook_id,dedupe_key,fields,status,received_at)
      VALUES($1,$2,$3,'{"phone":"+919800000000"}','needs_review',now()-make_interval(days=>$4)) RETURNING id`,
    [account, hookId, `r:${randomUUID()}`, days])).rows[0].id as string;
    const oldA = await receipt(A, hookA, 31), reviewA = await receipt(A, hookA, 10), freshA = await receipt(A, hookA, 1);
    const oldB = await receipt(B, hookB, 31), freshB = await receipt(B, hookB, 1);
    // Its send still waits for a person: the receipt stays, without its values.
    const openA = await receipt(A, hookA, 31);
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'unknown')", [A, `${A}:hook:${openA}`]);
    expect((await runDataRetentionSweep()).incomingHookReceipts).toBeGreaterThanOrEqual(2);
    const left = (await q('SELECT id::text AS id, fields IS NOT NULL AS kept FROM incoming_hook_receipts WHERE id = ANY($1::uuid[])', [[oldA, openA, reviewA, freshA, oldB, freshB]])).rows;
    expect(Object.fromEntries(left.map((r) => [r.id, r.kept]))).toEqual({ [openA]: false, [reviewA]: false, [freshA]: true, [freshB]: true });
  });

  it('deletes settled Instagram comment actions after 90 days and keeps queued and newer ones (igp-d)', async () => {
    const account = async (workspaceId: string) => (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,status) VALUES($1,$2,'retention','disconnected') RETURNING id`,
      [workspaceId, `74${randomInt(1e9, 9e9)}`])).rows[0].id as string;
    const igA = await account(A), igB = await account(B);
    let n = 0;
    const action = async (workspaceId: string, ig: string, status: string, days: number) => (await q(`INSERT INTO instagram_comment_actions
      (account_id,instagram_account_id,media_id,comment_id,action,status,created_at) VALUES($1,$2,'1',$3,'hide',$4,now()-make_interval(days=>$5)) RETURNING id::text AS id`,
    [workspaceId, ig, String(++n), status, days])).rows[0].id as string;
    const old = [await action(A, igA, 'done', 91), await action(A, igA, 'unknown', 91), await action(B, igB, 'failed', 91)];
    const kept = [await action(A, igA, 'queued', 91), await action(A, igA, 'done', 89), await action(B, igB, 'done', 1)];
    expect((await runDataRetentionSweep()).instagramCommentActions).toBeGreaterThanOrEqual(3);
    const left = (await q('SELECT id::text AS id FROM instagram_comment_actions WHERE id = ANY($1::uuid[])', [[...old, ...kept]])).rows.map((r) => r.id);
    expect(left.sort()).toEqual(kept.sort());
  });

  it('clears API request log rows after 30 days and failed webhook payloads after 7, with the switch off (v1.3-o)', async () => {
    const call = async (account: string, days: number) => (await q(`INSERT INTO api_request_log(account_id,api_key_id,method,route,status,duration_ms,created_at)
      VALUES($1,$2,'GET','/api/v1/me',200,5,now()-make_interval(days=>$3)) RETURNING id::text AS id`, [account, randomUUID(), days])).rows[0].id as string;
    const failed = async (account: string, days: number) => {
      const endpoint = (await q("INSERT INTO webhook_endpoints(account_id,url,secret,events) VALUES($1,'https://hook.example.test','x','{message.received}') RETURNING id", [account])).rows[0].id;
      return (await q(`INSERT INTO webhook_failed_payloads(account_id,endpoint_id,delivery_id,event,payload_encrypted,created_at)
        VALUES($1,$2,'d','message.received','x',now()-make_interval(days=>$3)) RETURNING id::text AS id`, [account, endpoint, days])).rows[0].id as string;
    };
    const calls = { old: [await call(A, 31), await call(B, 31)], kept: [await call(A, 29), await call(B, 1)] };
    const payloads = { old: [await failed(A, 8), await failed(B, 8)], kept: [await failed(A, 6), await failed(B, 1)] };
    const result = await runDataRetentionSweep();
    expect(result.apiRequestLogs).toBeGreaterThanOrEqual(2);
    expect(result.webhookFailedPayloads).toBeGreaterThanOrEqual(2);
    for (const [table, rows] of [['api_request_log', calls], ['webhook_failed_payloads', payloads]] as const) {
      const left = (await q(`SELECT id::text AS id FROM ${table} WHERE id = ANY($1::uuid[])`, [[...rows.old, ...rows.kept]])).rows.map((r) => r.id);
      expect(left.sort()).toEqual([...rows.kept].sort());
    }
  });

  it('deletes shop product views after 30 days and settled nudges after 400, never a pending one (v1.4-b)', async () => {
    const old: Record<string, string[]> = { shop_product_views: [], contact_nudges: [] }, kept: Record<string, string[]> = { shop_product_views: [], contact_nudges: [] };
    for (const [workspaceId, user] of [[A, ownerA], [B, ownerB]]) {
      const contact = (await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Views',$3) RETURNING id", [workspaceId, user, `9191${randomInt(10_000_000, 99_999_999)}`])).rows[0].id;
      const product = (await q("INSERT INTO shop_products(account_id,name,status) VALUES($1,'Soap','draft') RETURNING id", [workspaceId])).rows[0].id;
      const view = async (days: number) => (await q('INSERT INTO shop_product_views(account_id,contact_id,product_id,viewed_at) VALUES($1,$2,$3,now()-make_interval(days=>$4)) RETURNING id::text AS id',
        [workspaceId, contact, product, days])).rows[0].id as string;
      const nudge = async (status: string, days: number) => (await q(`INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key,status,created_at)
        VALUES($1,$2,'browse_reminder',$3,$4,now()-make_interval(days=>$5)) RETURNING id::text AS id`, [workspaceId, contact, randomUUID(), status, days])).rows[0].id as string;
      old.shop_product_views.push(await view(31));
      kept.shop_product_views.push(await view(29));
      old.contact_nudges.push(await nudge('sent', 401), await nudge('outcome_unknown', 401));
      kept.contact_nudges.push(await nudge('pending', 401), await nudge('sent', 399));
    }
    const result = await runDataRetentionSweep();
    expect(result.productViews).toBeGreaterThanOrEqual(2);
    expect(result.contactNudges).toBeGreaterThanOrEqual(4);
    for (const table of ['shop_product_views', 'contact_nudges']) {
      const left = (await q(`SELECT id::text AS id FROM ${table} WHERE id = ANY($1::uuid[])`, [[...old[table], ...kept[table]]])).rows.map((r) => r.id);
      expect(left.sort()).toEqual([...kept[table]].sort());
    }
  });

  it('deletes counted marketing sends after 30 days, never one the weekly limit still counts (ie-a)', async () => {
    const old: string[] = [], kept: string[] = [];
    for (const [workspaceId, user] of [[A, ownerA], [B, ownerB]]) {
      const contact = (await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Guard',$3) RETURNING id", [workspaceId, user, `9192${randomInt(10_000_000, 99_999_999)}`])).rows[0].id;
      const slot = async (days: number) => (await q(`INSERT INTO send_guard_ledger(account_id,contact_id,guard_key,source,created_at)
        VALUES($1,$2,$3,'campaign',now()-make_interval(days=>$4)) RETURNING id::text AS id`, [workspaceId, contact, randomUUID(), days])).rows[0].id as string;
      old.push(await slot(31));
      kept.push(await slot(29), await slot(1));
    }
    expect((await runDataRetentionSweep()).sendGuardLedger).toBeGreaterThanOrEqual(2);
    const left = (await q('SELECT id::text AS id FROM send_guard_ledger WHERE id = ANY($1::uuid[])', [[...old, ...kept]])).rows.map((r) => r.id);
    expect(left.sort()).toEqual([...kept].sort());
  });
});
