// ie-g: queues the due IndiaMART pulls. Nothing is read or queued while the switch is off. Jobs are INSERTs deduplicated per 5 minutes, so
// overlapping workers queue one each; the claim in handleIndiamartPullJob is what keeps a key to one call per interval.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { INDIAMART_PULL_JOB, indiamartEnabled } from './config';

/** scheduleWork runs often; the due list is read at most once a minute per process. */
const SCHEDULE_INTERVAL_MS = 60_000;
const BUCKET_MS = 5 * 60_000;
let lastSchedule = Number.NEGATIVE_INFINITY;

export const indiamartPullDedupeKey = (accountId: string, now: number): string => `indiamart-pull:${accountId}:${Math.floor(now / BUCKET_MS)}`;

/** Queues the due pulls; returns the number of due workspaces. */
export async function scheduleIndiamartPulls(now: number = Date.now(), force = false): Promise<number> {
  if (!indiamartEnabled()) return 0;
  if (!force && now - lastSchedule < SCHEDULE_INTERVAL_MS) return 0;
  lastSchedule = now;
  const prisma = getWorkerPrisma();
  const due = await prisma.$queryRaw<{ account_id: string }[]>`SELECT account_id::text AS account_id FROM indiamart_connections_due()`;
  for (const { account_id } of due) {
    await prisma.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${INDIAMART_PULL_JOB},${account_id}::uuid,'{}'::jsonb,${indiamartPullDedupeKey(account_id, now)},1)
      ON CONFLICT(dedupe_key) DO NOTHING`;
  }
  return due.length;
}
