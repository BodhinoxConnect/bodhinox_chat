// "Paste numbers" (ie-b) on a real PostgreSQL: contacts and the list are created together or not at all, opted-out and
// blocked people never become recipients, and nothing crosses a workspace. Isolated test database only.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError } from '@/lib/auth/errors';
import { campaignReach, createCampaign } from '@/lib/broadcasts/create-campaign';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import type { TenantContext } from '@/lib/db/tenant';
import { AudienceFilterError } from './filter';
import { createPastedList, listLists } from './lists';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), planned = randomUUID();
const agent = randomUUID(), masked = randomUUID(), viewer = randomUUID(), outsider = randomUUID();
const known = randomUUID(), optedOut = randomUUID(), blocked = randomUUID(), foreign = randomUUID();
const templateA = randomUUID(), templateB = randomUUID();
const plan = `paste_${randomUUID().slice(0, 8)}`;
const a: TenantContext = { accountId: A, userId: agent, role: 'agent' };
const b: TenantContext = { accountId: B, userId: outsider, role: 'owner' };
const p: TenantContext = { accountId: planned, userId: outsider, role: 'owner' };
const paste = (text: string, extra: object = {}) => ({ text, defaultCountryCode: '91', consentConfirmed: true, ...extra });
let owner: pg.Client;
const count = async (table: 'contacts' | 'contact_lists', account: string) =>
  (await owner.query(`SELECT count(*)::int AS n FROM ${table} WHERE account_id=$1`, [account])).rows[0].n as number;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('pasted numbers on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Paste test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[agent, masked, viewer, outsider]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Paste A',$2),($3,'Paste B',$4),($5,'Paste plan',$4)", [A, agent, B, outsider, planned]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role,mask_phone_numbers) VALUES
      ($1,$2,'agent',false),($1,$3,'agent',true),($1,$4,'viewer',false),($5,$6,'owner',false),($7,$6,'owner',false)`, [A, agent, masked, viewer, B, outsider, planned]);
    await owner.query(`INSERT INTO contacts(id,account_id,user_id,name,phone,opted_out_at,blocked_at) VALUES
      ($1,$5,$6,'Known','+919876500001',NULL,NULL),($2,$5,$6,'Out','+919876500002',now(),NULL),
      ($3,$5,$6,'Blocked','+919876500003',NULL,now()),($4,$7,$8,'Foreign','+919876500009',NULL,NULL)`,
      [known, optedOut, blocked, foreign, A, agent, B, outsider]);
    await owner.query("INSERT INTO message_templates(id,account_id,user_id,name,body_text,status) VALUES($1,$2,$3,'paste_a','Hi','APPROVED'),($4,$5,$6,'paste_b','Hi','APPROVED')",
      [templateA, A, agent, templateB, B, outsider]);
    await owner.query('INSERT INTO plans(id,name,features,limits) VALUES($1,\'Paste\',\'{}\',\'{"contacts":2,"lists":1}\')', [plan]);
    await owner.query("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active')", [planned, plan]);
  });
  afterAll(async () => {
    if (owner) {
      const accounts = [A, B, planned];
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [accounts]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accounts]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[agent, masked, viewer, outsider]]);
      await owner.query('DELETE FROM plans WHERE id=$1', [plan]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('creates only the missing contacts and one list, leaves out opted-out and blocked people, and stays in its workspace', async () => {
    const text = '9876500001, +91 98765 00002\n9876500003\n9876500009\n09876500009\n123';
    const at = new Date('2026-12-22T10:30:00Z');
    const { list, counts } = await createPastedList(a, paste(text), at);
    expect(list).toMatchObject({ name: 'Pasted numbers 2026-12-22 10:30', member_count: 4 });
    expect(counts).toEqual({ pasted: 4, completed: 3, duplicates: 1, invalid: 1, new_contacts: 1, opted_out: 2 });
    expect(await count('contacts', A)).toBe(4);
    // The same number is another workspace's contact: that one is neither used nor changed.
    expect((await owner.query('SELECT id, name FROM contacts WHERE account_id=$1', [B])).rows).toEqual([{ id: foreign, name: 'Foreign' }]);

    const audit = (await owner.query("SELECT user_id, resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action='lists.pasted'", [A])).rows;
    expect(audit).toEqual([{ user_id: agent, resource_id: list.id, metadata: { list_id: list.id, numbers: 4, new_contacts: 1, consent_confirmed: true } }]);
    expect(JSON.stringify(audit[0].metadata)).not.toContain('98765');

    const audience = { type: 'list' as const, listId: list.id };
    expect((await campaignReach(a, { audience })).count).toBe(2);
    const campaign = await createCampaign(a, { name: 'Pasted', templateId: templateA, audience, variables: {} });
    const recipients = (await owner.query('SELECT contact_id FROM broadcast_recipients WHERE broadcast_id=$1', [campaign.id])).rows.map((r) => r.contact_id);
    expect(recipients).toHaveLength(2);
    expect(recipients).toContain(known);
    expect(recipients).not.toContain(optedOut);
    expect(recipients).not.toContain(blocked);

    // Another workspace cannot use the list.
    await expect(campaignReach(b, { audience })).rejects.toThrow();
    await expect(createCampaign(b, { name: 'Steal', templateId: templateB, audience, variables: {} })).rejects.toMatchObject({ status: 400 });
    expect(await listLists(b)).toEqual([]);

    const again = await createPastedList(a, paste(text), at);
    expect(again.list.name).toBe('Pasted numbers 2026-12-22 10:30 (2)');
    expect(again.counts.new_contacts).toBe(0);
    expect(await count('contacts', A)).toBe(4);
  });

  it('refuses viewers and members with masked numbers, and writes nothing', async () => {
    const before = [await count('contacts', A), await count('contact_lists', A)];
    await expect(createPastedList({ ...a, userId: viewer, role: 'viewer' }, paste('9876511111'))).rejects.toThrow();
    await expect(createPastedList({ ...a, userId: viewer, role: 'viewer' }, paste('9876500001'))).rejects.toThrow();
    await expect(createPastedList({ ...a, userId: masked }, paste('9876511111'))).rejects.toBeInstanceOf(ForbiddenError);
    expect([await count('contacts', A), await count('contact_lists', A)]).toEqual(before);
  });

  it('refuses a missing consent, no valid number, more than 500 numbers and unknown fields', async () => {
    const many = Array.from({ length: 501 }, (_, i) => `98765${20000 + i}`).join('\n');
    await expect(createPastedList(a, paste('9876511111', { consentConfirmed: false }))).rejects.toThrow(/agreed to get WhatsApp/);
    await expect(createPastedList(a, { text: '9876511111' })).rejects.toThrow(/agreed to get WhatsApp/);
    await expect(createPastedList(a, paste('9876511111', { defaultCountryCode: null }))).rejects.toThrow('No valid numbers found');
    await expect(createPastedList(a, paste(many))).rejects.toThrow('Paste at most 500 numbers');
    await expect(createPastedList(a, paste('9876511111', { listId: randomUUID() }))).rejects.toBeInstanceOf(AudienceFilterError);
    await expect(createPastedList(a, null)).rejects.toBeInstanceOf(AudienceFilterError);
  });

  it('refuses over the plan\'s contacts or lists limit and rolls everything back', async () => {
    await expect(createPastedList(p, paste('9876522221\n9876522222\n9876522223'))).rejects.toMatchObject({ code: 'plan_limit' });
    expect([await count('contacts', planned), await count('contact_lists', planned)]).toEqual([0, 0]);
    await createPastedList(p, paste('9876522221', { name: 'First' }));
    // Room for one more contact but no list: the contact must not stay behind.
    await expect(createPastedList(p, paste('9876522222', { name: 'Second' }))).rejects.toMatchObject({ code: 'plan_limit' });
    expect([await count('contacts', planned), await count('contact_lists', planned)]).toEqual([1, 1]);
  });
});
