/**
 * The automation health scan (v1.5-k): runs every check, stores one row per workspace and IST day, and queues the daily
 * job. Server only, behind AI_AUTOMATION_DOCTOR_ENABLED. It reads as the worker, so the result never depends on who
 * asked; its only write is the workspace's automation_health_runs row. It changes no automation and tells nobody.
 */
import { istDay } from '@/lib/ai/retention';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { enqueueJob, enqueueTenantJobs } from '@/lib/jobs/queue';
import { automationDoctorEnabled } from './flag';
import { findingsHash, finishList } from './rules';
import { HEALTH_SIGNALS, scanWindow } from './signals';
import type { HealthFinding } from './types';

export const HEALTH_SCAN_JOB = 'automations.health_scan';

const SIGNAL_TIMEOUT_MS = '5000';
const MAX_ATTEMPTS = 2;
const CHECK_INTERVAL_MS = 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ScanResult { findings: HealthFinding[]; truncated: boolean; failedSignals: string[] }

/** Every check in its own short transaction, so a slow or failing one never hides the others. Throws when all fail. */
export async function scanWorkspace(accountId: string, now: Date = new Date()): Promise<ScanResult> {
  const window = scanWindow(now);
  const found: HealthFinding[] = [];
  const failedSignals: string[] = [];
  let cut = false;
  for (const signal of HEALTH_SIGNALS) {
    try {
      const result = await withTenant({ accountId, role: 'owner' }, async (tx) => {
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${SIGNAL_TIMEOUT_MS}, true)`;
        return signal.read(tx, accountId, window);
      }, getWorkerPrisma());
      found.push(...result.findings);
      cut ||= result.truncated === true;
    } catch (error) {
      // The name only: a database error can carry row values.
      console.error('[automation-health] check failed', { signal: signal.name, category: error instanceof Error ? error.name : 'Error' });
      failedSignals.push(signal.name);
    }
  }
  if (failedSignals.length === HEALTH_SIGNALS.length) throw new Error('Automation health scan failed');
  const { findings, truncated } = finishList(found);
  return { findings, truncated: truncated || cut, failedSignals };
}

/** Saves the day's row. An unchanged result keeps its explanations; a changed one clears them and any open request for them. */
export async function storeRun(accountId: string, result: ScanResult, now: Date = new Date()): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`
    INSERT INTO automation_health_runs AS r (account_id, day, findings, findings_hash, truncated, failed_signals, scanned_at)
    VALUES (${accountId}::uuid, ${istDay(now.getTime())}::date, ${JSON.stringify(result.findings)}::jsonb, ${findingsHash(result.findings)},
      ${result.truncated}, ${result.failedSignals}::text[], ${now}::timestamptz)
    ON CONFLICT (account_id, day) DO UPDATE SET findings=EXCLUDED.findings, findings_hash=EXCLUDED.findings_hash,
      truncated=EXCLUDED.truncated, failed_signals=EXCLUDED.failed_signals, scanned_at=EXCLUDED.scanned_at,
      explanations=CASE WHEN r.findings_hash=EXCLUDED.findings_hash THEN r.explanations ELSE '{}'::jsonb END,
      explain_claimed_at=CASE WHEN r.findings_hash=EXCLUDED.findings_hash THEN r.explain_claimed_at END`, getWorkerPrisma());
}

/** The automations.health_scan job. A job queued before the switch went off does nothing. */
export async function runHealthScan(accountId: string): Promise<{ stored: boolean }> {
  if (!automationDoctorEnabled()) return { stored: false };
  const now = new Date();
  await storeRun(accountId, await scanWorkspace(accountId, now), now);
  return { stored: true };
}

let lastCheck = Number.NEGATIVE_INFINITY;
let lastDay: string | null = null;
export function resetHealthScheduleForTests(): void {
  lastCheck = Number.NEGATIVE_INFINITY;
  lastDay = null;
}

/** One scan a day per workspace with something live. Returns 0 without a query while the switch is off. */
export async function scheduleHealthScans(now: number = Date.now(), force = false): Promise<number> {
  if (!automationDoctorEnabled()) return 0;
  const day = istDay(now);
  if (!force && (lastDay === day || now - lastCheck < CHECK_INTERVAL_MS)) return 0;
  lastCheck = now;
  const rows = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT account_id::text AS account_id FROM crm_accounts_for_scheduling()`;
  const queued = await enqueueTenantJobs(HEALTH_SCAN_JOB, {}, rows.filter((row) => UUID.test(row.account_id))
    .map((row) => ({ tenantId: row.account_id, dedupeKey: `automation-health:${row.account_id}:${day}` })), MAX_ATTEMPTS);
  lastDay = day;
  return queued;
}

/** "Check again": one job per workspace and minute. Pressed again in that minute after the scan ended, the same job runs again. */
export async function requestHealthScan(accountId: string, now: number = Date.now()): Promise<void> {
  await enqueueJob(HEALTH_SCAN_JOB, {}, {
    tenantId: accountId, dedupeKey: `automation-health:manual:${accountId}:${Math.floor(now / 60_000)}`, maxAttempts: MAX_ATTEMPTS, requeueCompleted: true,
  });
}
