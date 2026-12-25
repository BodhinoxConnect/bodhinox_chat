// V1 P3 row 11: the date calendar form, one per number. Agents set it up (RLS system_write lets them
// write only system-kind rows), a second call returns the same form, Meta's refusal is a status with
// its reason, and one workspace never reads, sets up or uses another workspace's calendar.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const meta = vi.hoisted(() => ({
  createFlow: vi.fn(),
  updateFlowMetadata: vi.fn(),
  uploadFlowJson: vi.fn(),
  publishFlow: vi.fn(),
  deprecateFlow: vi.fn(),
  deleteFlow: vi.fn(),
  getFlow: vi.fn(),
}));
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()),
  ...meta,
}));
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => (v.startsWith('enc:') ? v.slice(4) : 'plain-token'),
  encrypt: (v: string) => `enc:${v}`,
}));

import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { DATE_PICKER_KIND, getDateCalendar, readyCalendarForm, setupDateCalendar } from './date-calendar';
import { FormServiceError, createForm, listForms, updateForm } from './service';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'http://localhost:3000';

const accountA = randomUUID(), accountB = randomUUID();
const admin = randomUUID(), agent = randomUUID(), viewer = randomUUID(), adminB = randomUUID();
const asAgent: TenantContext = { accountId: accountA, userId: agent, role: 'agent' };
const asAdmin: TenantContext = { accountId: accountA, userId: admin, role: 'admin' };
const asViewer: TenantContext = { accountId: accountA, userId: viewer, role: 'viewer' };
const asB: TenantContext = { accountId: accountB, userId: adminB, role: 'admin' };
let owner: pg.Client;
let numberA = '', numberA2 = '', numberB = '', conversationA = '', conversationB = '';

const refusal = async (promise: Promise<unknown>): Promise<FormServiceError> => {
  const err = await promise.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(FormServiceError);
  return err as FormServiceError;
};
const calendarRows = (accountId: string) =>
  owner.query('SELECT id,whatsapp_config_id,system_kind,status FROM whatsapp_forms WHERE account_id=$1 AND system_kind IS NOT NULL', [accountId]).then((r) => r.rows);
const addNumber = async (accountId: string, userId: string, isDefault: boolean) =>
  (await owner.query(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
    VALUES($1,$2,$3,$4,'test-only-encrypted-token','connected',$5) RETURNING id`,
  [accountId, userId, randomUUID(), `waba-${randomUUID().slice(0, 8)}`, isDefault])).rows[0].id as string;
const addConversation = async (accountId: string, userId: string, numberId: string) => {
  const contact = (await owner.query('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
    [accountId, userId, `+9199${Math.floor(Math.random() * 1e8)}`, 'Date test'])).rows[0].id;
  return (await owner.query(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,last_message_text,last_message_at)
    VALUES($1,$2,$3,$4,'hello',NOW()) RETURNING id`, [accountId, userId, contact, numberId])).rows[0].id as string;
};

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('date calendar form (V1 P3 row 11)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    for (const id of [admin, agent, viewer, adminB]) {
      await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid,$2,'Date calendar test','test-only-hash')", [id, `${id}@example.invalid`]);
    }
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Date A',$3),($2,'Date B',$4)", [accountA, accountB, admin, adminB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent'),($1,$4,'viewer'),($5,$6,'admin')`,
      [accountA, admin, agent, viewer, accountB, adminB]);
    numberA = await addNumber(accountA, admin, true);
    numberA2 = await addNumber(accountA, admin, false);
    numberB = await addNumber(accountB, adminB, true);
    conversationA = await addConversation(accountA, admin, numberA);
    conversationB = await addConversation(accountB, adminB, numberB);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[admin, agent, viewer, adminB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => {
    for (const fn of Object.values(meta)) fn.mockReset();
    meta.createFlow.mockImplementation(async () => ({ id: `flow-${randomUUID()}` }));
    meta.uploadFlowJson.mockResolvedValue({ validation_errors: [] });
    meta.publishFlow.mockResolvedValue(undefined);
    meta.getFlow.mockResolvedValue({ status: 'PUBLISHED' });
    meta.updateFlowMetadata.mockResolvedValue(undefined);
    meta.deleteFlow.mockResolvedValue(undefined);
    meta.deprecateFlow.mockResolvedValue(undefined);
  });

  it('an agent sets it up once per number; a second call returns the same form', async () => {
    expect(await getDateCalendar(asAgent, numberA)).toEqual({ status: 'none', reason: null, form_id: null });
    const first = await setupDateCalendar(asAgent, numberA);
    expect(first).toMatchObject({ status: 'ready', reason: null });
    const again = await setupDateCalendar(asAgent, numberA);
    expect(again).toEqual(first);
    expect(meta.createFlow).toHaveBeenCalledTimes(1);
    expect(await calendarRows(accountA)).toEqual([{ id: first.form_id, whatsapp_config_id: numberA, system_kind: DATE_PICKER_KIND, status: 'published' }]);
    expect(await getDateCalendar(asViewer, numberA)).toEqual(first);
  });

  it('two setups at once still leave one form', async () => {
    const [x, y] = await Promise.all([setupDateCalendar(asAgent, numberA2), setupDateCalendar(asAdmin, numberA2)]);
    expect(x.form_id).toBe(y.form_id);
    expect((await calendarRows(accountA)).filter((r) => r.whatsapp_config_id === numberA2)).toHaveLength(1);
  });

  it('a viewer cannot set it up', async () => {
    expect((await refusal(setupDateCalendar(asViewer, numberA))).status).toBe(403);
  });

  it('Meta refusing the form is a rejected status with the reason, and a later call retries', async () => {
    meta.uploadFlowJson.mockResolvedValue({ validation_errors: [{ error: 'INVALID_PROPERTY', message: 'DatePicker is not allowed here' }] });
    const fresh = await addNumber(accountA, admin, false);
    expect(await setupDateCalendar(asAgent, fresh)).toMatchObject({ status: 'rejected', reason: 'DatePicker is not allowed here' });
    meta.uploadFlowJson.mockResolvedValue({ validation_errors: [] });
    expect(await setupDateCalendar(asAgent, fresh)).toMatchObject({ status: 'ready', reason: null });
  });

  it('the calendar is not in the forms list and cannot be edited there', async () => {
    const { form_id } = await getDateCalendar(asAdmin, numberA);
    expect((await listForms(asAdmin)).map((f) => f.id)).not.toContain(form_id);
    expect((await refusal(updateForm(asAdmin, form_id!, { name: 'Renamed' }))).status).toBe(409);
  });

  it('system_write lets an agent touch only system forms', async () => {
    const regular = await createForm(asAdmin, { name: `Regular ${randomUUID().slice(0, 6)}`, category: 'OTHER' as never });
    const { count } = await withTenant(asAgent, (tx) => tx.whatsapp_forms.updateMany({ where: { id: regular.id }, data: { name: 'agent edit' } }));
    expect(count).toBe(0);
    // Nor can an agent mark a person's form as a system form, or insert an unmarked one.
    const marked = await withTenant(asAgent, (tx) => tx.whatsapp_forms.updateMany({ where: { id: regular.id }, data: { system_kind: DATE_PICKER_KIND } }));
    expect(marked.count).toBe(0);
    await expect(withTenant(asAgent, (tx) => tx.whatsapp_forms.create({ data: { account_id: accountA, user_id: agent, name: 'agent made',
      category: 'OTHER', definition: {} } }))).rejects.toThrow();
  });

  it('one workspace never reads, sets up or uses another workspace\'s calendar', async () => {
    const ownB = await setupDateCalendar(asB, numberB);
    expect(ownB.status).toBe('ready');
    // A's member with B's number: not found, and nothing is made for either workspace.
    const beforeA = await calendarRows(accountA);
    expect((await refusal(getDateCalendar(asAdmin, numberB))).status).toBe(404);
    expect((await refusal(setupDateCalendar(asAgent, numberB))).status).toBe(404);
    expect(await calendarRows(accountA)).toEqual(beforeA);
    expect(await calendarRows(accountB)).toHaveLength(1);
    // The engine's read is scoped to the run's own workspace: B's conversation under A finds nothing.
    const formA = (await getDateCalendar(asAdmin, numberA)).form_id;
    expect(await readyCalendarForm(accountA, conversationA)).toBe(formA);
    expect(await readyCalendarForm(accountA, conversationB)).toBeNull();
    expect(await readyCalendarForm(accountB, conversationB)).toBe(ownB.form_id);
    expect(await readyCalendarForm(accountB, conversationA)).toBeNull();
  });
});
