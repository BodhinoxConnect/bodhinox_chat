import type { PrismaClient } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { isStaging } from './app-env';

/**
 * Boot check against the database's environment marker (ops_environment via crm_claim_environment).
 * Staging: refuses to start unless the database is marked staging. The marker can be claimed only on
 * an unmarked database with no workspaces, so staging never runs on a copy of production.
 * Production (NODE_ENV=production only): stamps `production`; never throws. A database already marked
 * staging is logged, nothing else. Called once per process by the worker and src/instrumentation.ts.
 */
type Db = Pick<PrismaClient, '$queryRaw'>;
type Env = Record<string, string | undefined>;

let once: Promise<void> | null = null;

async function claim(db: Db, env: 'production' | 'staging'): Promise<string | null> {
  const rows = await db.$queryRaw<{ env: string | null }[]>`SELECT crm_claim_environment(${env}) AS env`;
  return rows[0]?.env ?? null;
}

async function check(db: Db | (() => Db), env: Env): Promise<void> {
  const resolve = () => (typeof db === 'function' ? db() : db);
  if (isStaging(env)) {
    const marked = await claim(resolve(), 'staging').catch(() => null);
    if (marked !== 'staging') throw new Error('Staging refused to start: this database is not marked staging');
    return;
  }
  if (env.NODE_ENV !== 'production') return;
  try {
    if (await claim(resolve(), 'production') === 'staging') console.error('[boot] database is marked staging');
  } catch { /* the marker never stops a production boot */ }
}

export function assertEnvironmentAtBoot(db: Db | (() => Db) = getWorkerPrisma, env: Env = process.env): Promise<void> {
  once ??= check(db, env);
  return once;
}

/** Tests only. */
export function resetBootGuardForTests(): void { once = null; }
