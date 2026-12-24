// v2.4-e2: every 6 hours per process, one commerce.link_page_grid job per workspace whose link page grid is on with an
// Instagram account (crm_accounts_for_link_page_grid(), worker only), dedupe lpgrid:<acct>:<slot>. Nothing, not even a
// query, while LINK_PAGE_V2_ENABLED is off or Instagram is not configured.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { instagramConfig } from '@/lib/instagram/config';
import { linkPageV2Enabled } from './link-page-config';
import { LINK_PAGE_GRID_JOB } from './link-page-grid';

export const LINK_PAGE_GRID_INTERVAL_MS = 6 * 60 * 60_000;

let lastSchedule = Number.NEGATIVE_INFINITY;
let missingFunctionLogged = false;

/** Queues one refresh per listed workspace; returns how many workspaces were listed. */
export async function scheduleLinkPageGridRefresh(now: number = Date.now(), force = false): Promise<number> {
  if (!force && now - lastSchedule < LINK_PAGE_GRID_INTERVAL_MS) return 0;
  lastSchedule = now;
  if (!linkPageV2Enabled() || !instagramConfig()) return 0;
  let accounts: { account_id: string }[];
  try {
    accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`
      SELECT account_id::text AS account_id FROM crm_accounts_for_link_page_grid()`;
  } catch (error) {
    if (/crm_accounts_for_link_page_grid|42883/.test(error instanceof Error ? error.message : '')) {
      if (!missingFunctionLogged) console.error('[link-page] grid sweep function missing');
      missingFunctionLogged = true;
      return 0;
    }
    throw error;
  }
  const slot = Math.floor(now / LINK_PAGE_GRID_INTERVAL_MS);
  for (const { account_id } of accounts) {
    await getWorkerPrisma().$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${LINK_PAGE_GRID_JOB},${account_id}::uuid,'{}'::jsonb,${`lpgrid:${account_id}:${slot}`},3)
      ON CONFLICT(dedupe_key) DO NOTHING`;
  }
  return accounts.length;
}

/** Test hook. */
export function resetLinkPageGridScheduleForTests(): void {
  lastSchedule = Number.NEGATIVE_INFINITY;
  missingFunctionLogged = false;
}
