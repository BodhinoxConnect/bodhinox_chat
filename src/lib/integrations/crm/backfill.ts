// "Send existing contacts" (left-b, CRM_BACKFILL_ENABLED): queues the contacts a CRM does not have yet, a page at a time.
//
// A run is a crm_backfill_runs row. An admin starts it; a crm.sync 'backfill_page' job in the connection's own lane then queues up to 100
// ordinary contact_push jobs and the next page after them. push-contact does the sending, so everybody is looked up first, linked when
// found and created once when not: contacts that are linked or were tried before are never picked, and a second run adds nobody twice.
// One page is one transaction: the jobs, their log rows, the cursor and the next page are saved together or not at all.
// The run holds ids and counts only, and nothing is logged about a person.
import { suspensionReason } from '@/lib/billing/suspension';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { auditTx } from '@/lib/payments/ledger';
import { assertLiveEffects } from '@/lib/runtime/dry-run-guard';
import { crmBackfillEnabled } from './config';
import { crmConnectionRow, CrmRequestError, crmWorkerTx, type CrmActor } from './connection';
import {
  CRM_BACKFILL_KIND, CRM_CORE_SOURCES, type CrmBackfillPreview, type CrmBackfillRunDto, type CrmConnectionStatus, type CrmProvider,
} from './providers';
import { crmAvailable } from './registry';
import { CRM_SYNC_JOB, queueCrmSyncTx } from './sync-queue';

export const CRM_BACKFILL_RUN_CAP = 2000;
export const CRM_BACKFILL_PAGE = 100;
/** Between two contacts, so that a chat log or a new contact gets its turn in the same lane. */
export const CRM_BACKFILL_SPACING_MS = 300;
/** A run nobody touched for this long has lost its job. */
const STALE_MINUTES = 30;

const tenantOf = (actor: CrmActor) => ({ accountId: actor.accountId, userId: actor.userId, role: actor.role });

interface RunRow { id: string; status: CrmBackfillRunDto['status']; queued: number; cap: number; stop_code: string | null; created_at: Date; finished_at: Date | null }
const runDto = (row: RunRow): CrmBackfillRunDto => ({
  id: row.id, status: row.status, queued: row.queued, cap: row.cap, stop_code: row.stop_code, created_at: row.created_at.toISOString(),
  finished_at: row.finished_at?.toISOString() ?? null,
});

/** How many contacts a run would send and which fields. The page query in runBackfillPage picks by the same rules. */
export async function previewCrmBackfill(actor: CrmActor, provider: CrmProvider): Promise<CrmBackfillPreview> {
  const { accountId } = actor;
  return withTenant(tenantOf(actor), async (tx) => {
    const connection = await crmConnectionRow(tx, accountId, provider);
    if (!connection) throw new CrmRequestError('not_connected');
    const [{ eligible }] = await tx.$queryRaw<{ eligible: number }[]>`SELECT count(*)::int AS eligible FROM contacts c
      WHERE c.account_id=${accountId}::uuid AND c.phone_normalized <> ''
        AND NOT EXISTS (SELECT 1 FROM crm_record_links l WHERE l.connection_id=${connection.id}::uuid AND l.contact_id=c.id)
        AND NOT EXISTS (SELECT 1 FROM crm_sync_log g WHERE g.connection_id=${connection.id}::uuid AND g.dedupe_key='contact_push:' || c.id::text)`;
    const map = connection.field_map;
    const names = map.length ? await tx.$queryRaw<{ id: string; name: string }[]>`SELECT id::text AS id, field_name AS name FROM custom_fields
      WHERE account_id=${accountId}::uuid AND id = ANY(${map.map((entry) => entry.custom_field_id)}::uuid[])` : [];
    const [run] = await tx.$queryRaw<RunRow[]>`SELECT id::text AS id, status, queued, cap, stop_code, created_at, finished_at FROM crm_backfill_runs
      WHERE account_id=${accountId}::uuid AND connection_id=${connection.id}::uuid ORDER BY created_at DESC, id DESC LIMIT 1`;
    return {
      eligible, will_send: Math.min(eligible, CRM_BACKFILL_RUN_CAP), cap: CRM_BACKFILL_RUN_CAP,
      fields: {
        core: CRM_CORE_SOURCES,
        custom: map.flatMap((entry) => {
          const field = names.find((row) => row.id === entry.custom_field_id);
          return field ? [{ name: field.name, target: entry.target }] : [];
        }),
      },
      run: run ? runDto(run) : null,
    };
  });
}

/** Starts a run and queues its first page in the same transaction. The route has checked the admin role; row-level security asks again. */
export async function startCrmBackfill(actor: CrmActor, provider: CrmProvider): Promise<CrmBackfillRunDto> {
  const { accountId, userId } = actor;
  if (!crmBackfillEnabled() || !crmAvailable(provider)) throw new CrmRequestError('not_enabled');
  return withTenant(tenantOf(actor), async (tx) => {
    const connection = await crmConnectionRow(tx, accountId, provider);
    if (!connection) throw new CrmRequestError('not_connected');
    if (connection.status !== 'active') throw new CrmRequestError('reconnect_needed');
    await tx.$executeRaw`UPDATE crm_backfill_runs SET status='stopped', stop_code='stalled', finished_at=now()
      WHERE account_id=${accountId}::uuid AND connection_id=${connection.id}::uuid AND status='running'
        AND updated_at < now() - make_interval(mins => ${STALE_MINUTES}::int)`;
    const [run] = await tx.$queryRaw<RunRow[]>`INSERT INTO crm_backfill_runs(connection_id, cap, started_by)
      VALUES(${connection.id}::uuid, ${CRM_BACKFILL_RUN_CAP}, ${userId}::uuid)
      ON CONFLICT (connection_id) WHERE status='running' DO NOTHING
      RETURNING id::text AS id, status, queued, cap, stop_code, created_at, finished_at`;
    if (!run) throw new CrmRequestError('backfill_running');
    await queuePageTx(tx, accountId, connection.id, run.id, 0);
    await auditTx(tx, accountId, userId, 'integrations.crm_backfill_start', connection.id, { provider, cap: CRM_BACKFILL_RUN_CAP });
    return runDto(run);
  });
}

/** Stops the running run; false when there is none. The contacts of the current page (at most 100) are queued already and still go out. */
export async function stopCrmBackfill(actor: CrmActor, provider: CrmProvider): Promise<boolean> {
  const { accountId, userId } = actor;
  return withTenant(tenantOf(actor), async (tx) => {
    const connection = await crmConnectionRow(tx, accountId, provider);
    if (!connection) return false;
    const stopped = await tx.$executeRaw`UPDATE crm_backfill_runs SET status='stopped', stop_code='stopped_by_admin', finished_at=now()
      WHERE account_id=${accountId}::uuid AND connection_id=${connection.id}::uuid AND status='running'`;
    if (stopped) await auditTx(tx, accountId, userId, 'integrations.crm_backfill_stop', connection.id, { provider });
    return stopped > 0;
  });
}

const queuePageTx = (tx: TenantTransaction, accountId: string, connectionId: string, runId: string, walked: number, runAt?: Date) =>
  queueCrmSyncTx(tx, { accountId, connectionId, kind: CRM_BACKFILL_KIND, subjectId: runId, dedupeKey: `crm:${connectionId}:backfill:${runId}:${walked}`, runAt });

/** The worker's part: queues the next page of a running run. A run that was stopped or finished meanwhile does nothing. */
export async function runBackfillPage(input: { accountId: string; connectionId: string; runId: string; status: CrmConnectionStatus }): Promise<void> {
  const { accountId, connectionId, runId } = input;
  assertLiveEffects('job');
  await crmWorkerTx(accountId, async (tx) => {
    const [run] = await tx.$queryRaw<{ status: string; cap: number; walked: number; queued: number; cursor: string | null }[]>`
      SELECT status, cap, walked, queued, cursor_contact_id::text AS cursor FROM crm_backfill_runs
      WHERE account_id=${accountId}::uuid AND connection_id=${connectionId}::uuid AND id=${runId}::uuid FOR UPDATE`;
    if (run?.status !== 'running') return;
    const stop = input.status !== 'active' ? 'reconnect_needed' : (await suspensionReason(tx, accountId)) ? 'workspace_paused' : null;
    if (stop) {
      await tx.$executeRaw`UPDATE crm_backfill_runs SET status='stopped', stop_code=${stop}, finished_at=now()
        WHERE account_id=${accountId}::uuid AND id=${runId}::uuid`;
      return;
    }
    const page = Math.min(CRM_BACKFILL_PAGE, run.cap - run.queued);
    // `manual`: an admin asked for these, so "Send new contacts" being off does not stop them. The log row marks a contact as tried at once.
    const [done] = await tx.$queryRaw<{ picked: number; inserted: number; last: string | null }[]>`
      WITH picked AS (
        SELECT c.id, row_number() OVER (ORDER BY c.id) AS n FROM contacts c
        WHERE c.account_id=${accountId}::uuid AND (${run.cursor}::uuid IS NULL OR c.id > ${run.cursor}::uuid) AND c.phone_normalized <> ''
          AND NOT EXISTS (SELECT 1 FROM crm_record_links l WHERE l.connection_id=${connectionId}::uuid AND l.contact_id=c.id)
          AND NOT EXISTS (SELECT 1 FROM crm_sync_log g WHERE g.connection_id=${connectionId}::uuid AND g.dedupe_key='contact_push:' || c.id::text)
        ORDER BY c.id LIMIT ${page}
      ), queued AS (
        INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, run_at, max_attempts)
        SELECT ${CRM_SYNC_JOB}, ${accountId}::uuid,
          jsonb_build_object('connectionId', ${connectionId}::text, 'kind', 'contact_push', 'subjectId', p.id::text, 'manual', true, 'backfill', true),
          'crm:' || ${connectionId}::text || ':contact_push:' || p.id::text || ':bf', 'crm:' || ${connectionId}::text,
          now() + p.n * make_interval(secs => ${CRM_BACKFILL_SPACING_MS}::float8 / 1000), 5
        FROM picked p ON CONFLICT (dedupe_key) DO NOTHING RETURNING (payload->>'subjectId')::uuid AS id
      ), logged AS (
        INSERT INTO crm_sync_log(account_id, connection_id, kind, dedupe_key, subject_id, contact_id, status)
        SELECT ${accountId}::uuid, ${connectionId}::uuid, 'contact_push', 'contact_push:' || q.id::text, q.id, q.id, 'working' FROM queued q
        ON CONFLICT (connection_id, dedupe_key) DO NOTHING
      )
      SELECT (SELECT count(*) FROM picked)::int AS picked, (SELECT count(*) FROM queued)::int AS inserted,
        (SELECT p.id::text FROM picked p ORDER BY p.id DESC LIMIT 1) AS last`;
    const walked = run.walked + done.picked, queued = run.queued + done.inserted;
    const capped = queued >= run.cap, finished = capped || done.picked < page;
    await tx.$executeRaw`UPDATE crm_backfill_runs SET cursor_contact_id=COALESCE(${done.last}::uuid, cursor_contact_id), walked=${walked}, queued=${queued},
        status=${finished ? 'done' : 'running'}, stop_code=${capped ? 'cap_reached' : null}, finished_at=CASE WHEN ${finished}::boolean THEN now() END
      WHERE account_id=${accountId}::uuid AND id=${runId}::uuid`;
    // After this page's contacts, which are in the same lane.
    if (!finished) await queuePageTx(tx, accountId, connectionId, runId, walked, new Date(Date.now() + done.picked * CRM_BACKFILL_SPACING_MS + 1000));
  });
}
