// consent_settings (v1.1-h) on PostgreSQL: forced RLS, admins write, members and the worker read, workspaces stay
// apart, the CHECKs refuse what the route would, and a save leaves one audit row without the words or texts.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import {
  DEFAULT_WHATSAPP_CONSENT_SETTINGS, loadWhatsAppConsentSettings, saveWhatsAppConsentSettings, workerWhatsAppConsentSettings,
} from './consent-settings';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const users = { owner: randomUUID(), admin: randomUUID(), agent: randomUUID(), viewer: randomUUID(), ownerB: randomUUID() };
let db: pg.Client;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const tenant = (role: 'owner' | 'admin' | 'agent' | 'viewer') => ({ accountId: A, userId: users[role], role });
const tenantB = { accountId: B, userId: users.ownerB, role: 'owner' as const };
const saved = { ...DEFAULT_WHATSAPP_CONSENT_SETTINGS, opt_out_keywords: ['privateword', 'no más'], opt_out_reply: 'Private reply text.',
  resubscribe_button: true, resubscribe_label: 'Come back' };

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WhatsApp consent settings (v1.1-h)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    for (const id of Object.values(users))
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Consent','test-only-hash')", [id, `${id}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Consent A',$2),($3,'Consent B',$4)", [A, users.owner, B, users.ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')",
      [A, users.owner, users.admin, users.agent, users.viewer, B, users.ownerB]);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [Object.values(users)]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('lets an admin save and every member and the worker read, with one audit row of counts', async () => {
    expect(await loadWhatsAppConsentSettings(tenant('viewer'))).toEqual(DEFAULT_WHATSAPP_CONSENT_SETTINGS);
    expect(await saveWhatsAppConsentSettings(tenant('admin'), saved)).toEqual(saved);
    expect(await loadWhatsAppConsentSettings(tenant('viewer'))).toEqual(saved);
    expect(await workerWhatsAppConsentSettings(A)).toEqual(saved);
    const audit = await q("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='consent_settings.updated'", [A]);
    expect(audit).toEqual([{ user_id: users.admin, metadata: { opt_out_keywords: 2, opt_in_keywords: 0, opt_out_reply: true, opt_in_reply: false,
      resubscribe_button: true, all_channels: false, marketing_enabled: true, api_opt_out_enabled: false } }]);
  });

  it('refuses an agent and a viewer, and a worker write', async () => {
    for (const role of ['agent', 'viewer'] as const)
      await expect(saveWhatsAppConsentSettings(tenant(role), { ...saved, opt_out_keywords: ['other'] })).rejects.toThrow();
    await expect(withTenant({ accountId: A, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE consent_settings SET all_channels=true`, getWorkerPrisma()))
      .rejects.toThrow(/permission denied/);
    expect(await workerWhatsAppConsentSettings(A)).toEqual(saved);
  });

  it('keeps workspaces apart', async () => {
    expect(await loadWhatsAppConsentSettings(tenantB)).toEqual(DEFAULT_WHATSAPP_CONSENT_SETTINGS);
    expect(await withTenant(tenantB, (tx) => tx.$queryRaw`SELECT account_id FROM consent_settings`)).toEqual([]);
    expect(await withTenant(tenantB, (tx) => tx.$executeRaw`UPDATE consent_settings SET all_channels=true WHERE account_id=${A}::uuid`)).toBe(0);
    await expect(withTenant(tenantB, (tx) => tx.$executeRaw`INSERT INTO consent_settings(account_id) VALUES(${A}::uuid)`)).rejects.toThrow();
    expect(await workerWhatsAppConsentSettings(A)).toEqual(saved);
  });

  it.each([
    ['an un-normalised word', { opt_out_keywords: ['Basta '] }],
    ['a reply over 1,000 characters', { opt_in_reply: 'x'.repeat(1001) }],
    ['a label over 20 characters', { resubscribe_label: 'x'.repeat(21) }],
    ['a button without an opt-out reply', { opt_out_reply: null }],
  ])('refuses %s in the database', async (_name, patch) => {
    await expect(saveWhatsAppConsentSettings(tenant('admin'), { ...saved, ...patch })).rejects.toThrow(/check constraint/i);
    expect(await workerWhatsAppConsentSettings(A)).toEqual(saved);
  });
});
