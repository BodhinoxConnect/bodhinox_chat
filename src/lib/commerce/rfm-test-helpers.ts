/** Fixtures of the two v1.4-i real-database test files. Test code only: uses the disposable test database. */
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';

const file = config({ path: '.env.test', quiet: true }).parsed;
export const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || file?.DATABASE_URL;
export const workerUrl = process.env.TEST_WORKER_DATABASE_URL || file?.WORKER_DATABASE_URL;
export const configured = Boolean(ownerUrl && appUrl && workerUrl);
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const DAY = 86_400_000;
const CONTACT_JOB = 'commerce.rfm_refresh_contact';
const ADDRESS = JSON.stringify({ name: 'Asha', phone: '+919800000000', line1: '1 MG Road', city: 'Bengaluru', state: 'KA', state_code: 'KA', postal_code: '560001', country: 'IN' });
const user = randomUUID();
const accounts: string[] = [];
let db: pg.Client;
let phone = 0;

export const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = [], client: pg.Client = db) => (await client.query(sql, params)).rows as T[];

export async function setup(): Promise<void> {
  db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
  const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
  if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
  await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Groups test','test-only-hash')", [user, `${user}@example.invalid`]);
}

export async function teardown(): Promise<void> {
  if (db) {
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [accounts]);
    await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [accounts]);
    await q('DELETE FROM auth_users WHERE id=$1', [user]);
    await db.end();
  }
  await disconnectDatabases();
}

/** A workspace of its own for each test, so counts and cut points are only its own. */
export async function workspace(): Promise<string> {
  const id = randomUUID();
  accounts.push(id);
  await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Groups',$2)", [id, user]);
  await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, user]);
  return id;
}
export const ctx = (accountId: string, role: 'owner' | 'admin' | 'agent' | 'viewer' = 'owner') => ({ accountId, userId: user, role });

export async function contact(account: string): Promise<string> {
  return (await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Asha') RETURNING id",
    [account, user, `+1518${String(Date.now()).slice(-6)}${String(phone++).padStart(4, '0')}`]))[0].id;
}

export interface OrderOver { days?: number; total?: number; refunded?: number; status?: string; paid?: boolean; currency?: string }
export const ORDER = `INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,discount_minor,shipping_minor,tax_minor,tax_inclusive,total_minor,
  status,priced_at,shipping_address,amount_paid_minor,amount_refunded_minor,paid_at,created_at)
  VALUES($1,'storefront',$2,$3,$4,0,0,0,true,$4,$5,now(),$6::jsonb,$7,$8,$9,$10) RETURNING id`;
export function orderValues(account: string, person: string, over: OrderOver = {}): unknown[] {
  const { days = 1, total = 10_000, refunded = 0, status = 'paid', paid = true, currency = 'INR' } = over;
  const at = new Date(Date.now() - days * DAY - 60_000);
  return [account, person, currency, total, status, ADDRESS, paid ? total : 0, refunded, paid ? at : null, at];
}
export const order = async (account: string, person: string, over: OrderOver = {}) =>
  (await q<{ id: string }>(ORDER, orderValues(account, person, over)))[0].id;
/** A buyer with `count` orders, the last one `days` ago. */
export async function buyer(account: string, count: number, days: number, total = 10_000): Promise<string> {
  const person = await contact(account);
  for (let i = 0; i < count; i++) await order(account, person, { days: days + i, total });
  return person;
}

export interface StatRow {
  contact_id: string; segment: string; big_spender: boolean; orders_count: number; net_minor: string;
  recency_score: number; frequency_score: number; monetary_score: number;
}
export const stats = (account: string) => q<StatRow>(`SELECT contact_id::text, segment, big_spender, orders_count, net_minor::text,
  recency_score, frequency_score, monetary_score FROM contact_purchase_stats WHERE account_id=$1 ORDER BY contact_id`, [account]);
export const statOf = async (account: string, person: string) => (await stats(account)).find((row) => row.contact_id === person);

/** The one-buyer jobs the trigger queued. */
export const jobs = (account: string) => q<{ contact: string; run_at: Date }>(
  "SELECT payload->>'contactId' AS contact, run_at FROM jobs WHERE tenant_id=$1 AND type=$2 ORDER BY dedupe_key", [account, CONTACT_JOB]);
export const clearJobs = (account: string) => q('DELETE FROM jobs WHERE tenant_id=$1 AND type=$2', [account, CONTACT_JOB]);
