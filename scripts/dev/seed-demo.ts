// Fills the LOCAL Docker test database with demo data for one workspace, so every screen can be
// looked at with something on it. Local only: it refuses any database that is not the loopback
// Docker test database from .env.test.docker. Never part of CI or the test suites. Re-runnable:
// every row has a deterministic id and each module inserts with ON CONFLICT DO NOTHING.
//
//   npx tsx scripts/dev/seed-demo.ts <owner-email> [module ...]
//
// Each file in scripts/dev/demo/ exports `seed(db, ctx)`; `core` runs first (number, tags,
// contacts, conversations, messages) and the others build on its ids.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { parse } from 'dotenv';

const root = path.resolve(__dirname, '..', '..');

export interface DemoCtx {
  accountId: string;
  userId: string;
  /** The seeded WhatsApp number (whatsapp_config.id). */
  numberId: string;
  now: Date;
  /** A deterministic UUID for a key, the same on every run. */
  id: (key: string) => string;
  contactId: (i: number) => string;
  conversationId: (i: number) => string;
  contacts: number;
  conversations: number;
  /** The app's own encryption, with the local test key (for token columns). */
  encrypt: (value: string) => string;
}

export const CONTACTS = 60;
export const CONVERSATIONS = 40;
export const MODULES = ['core', 'automation', 'campaigns', 'ads', 'commerce', 'sales', 'ai', 'instagram', 'workspace', 'features', 'windows'] as const;

function localUrl(): string {
  const file = path.join(root, '.env.test.docker');
  if (!fs.existsSync(file)) throw new Error('.env.test.docker is missing: run node scripts/test-db-local.cjs setup first');
  const value = parse(fs.readFileSync(file)).MIGRATION_DATABASE_URL;
  const url = new URL(value);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.port !== '55432' || !/test/i.test(url.pathname))
    throw new Error('refusing: MIGRATION_DATABASE_URL is not the local Docker test database');
  return value;
}

async function main() {
  const [email, ...picked] = process.argv.slice(2);
  if (!email) throw new Error('usage: seed-demo.ts <owner-email> [module ...]');
  const modules = picked.length ? picked : [...MODULES];
  const unknown = modules.filter((name) => !(MODULES as readonly string[]).includes(name));
  if (unknown.length) throw new Error(`unknown module(s): ${unknown.join(', ')} (known: ${MODULES.join(', ')})`);
  Object.assign(process.env, { ENCRYPTION_KEY: parse(fs.readFileSync(path.join(root, '.env.test'))).ENCRYPTION_KEY });
  const { encrypt } = await import('../../src/lib/whatsapp/encryption');
  const db = new pg.Client({ connectionString: localUrl() });
  await db.connect();
  try {
    const found = await db.query(
      `SELECT m.account_id, u.id AS user_id FROM auth_users u JOIN account_memberships m ON m.user_id=u.id WHERE lower(u.email)=lower($1) ORDER BY m.created_at LIMIT 1`, [email]);
    if (!found.rows[0]) throw new Error('no workspace for that email in the local database');
    const { account_id: accountId, user_id: userId } = found.rows[0] as { account_id: string; user_id: string };
    const id = (key: string) => {
      const h = crypto.createHash('md5').update(`${accountId}:${key}`).digest('hex');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
    };
    const ctx: DemoCtx = {
      accountId, userId, numberId: id('number'), now: new Date(), id, encrypt,
      contactId: (i) => id(`contact-${i}`), conversationId: (i) => id(`conv-${i}`), contacts: CONTACTS, conversations: CONVERSATIONS,
    };
    for (const name of modules) {
      const mod = (await import(`./demo/${name}`)) as { seed: (db: pg.Client, ctx: DemoCtx) => Promise<void> };
      await db.query('BEGIN');
      try {
        await db.query("SELECT set_config('app.account_id',$1,true), set_config('app.account_role','owner',true)", [accountId]);
        await mod.seed(db, ctx);
        await db.query('COMMIT');
        console.log(`+ ${name}`);
      } catch (error) {
        await db.query('ROLLBACK');
        console.error(`x ${name}: ${error instanceof Error ? error.message : 'failed'}`);
        process.exitCode = 1;
      }
    }
  } finally { await db.end(); }
}

main().catch((error: unknown) => {
  console.error('[seed-demo] failed:', error instanceof Error ? error.message.replace(/postgres(ql)?:\/\/\S+/g, '<url>') : 'Error');
  process.exit(1);
});
