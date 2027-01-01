// New leads of a Meta lead form as rows in a Google Sheet (backlog 55): one rule per form, one row per lead. leads.ts
// queues it (lead-sheet-queue.ts) in the transaction that stores the lead; the lead itself always stays in our own list.
//
// One row per lead: the state row is unique per lead, the append runs under an outbound intent, and the sheet has a "Lead ID"
// column that is read in full before every append. After an unclear answer from Google the row is looked for again: found
// means added. Not found proves nothing (the write can still be on its way), so it is never written a second time by
// itself: after the last look an admin decides under Settings > Needs review.
//
// Columns are found by their name in row 1, which saving the rule fills in. An answer whose column was renamed or removed goes
// to "Other answers". Without "Lead ID" or "Other answers", nothing is written and the lead shows why. Values are sent RAW, so a text
// that starts with = + - or @ stays text. Logs, audit rows and alerts hold ids and codes only.
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { workspaceTimezone } from '@/lib/analytics/range';
import { requireFeature } from '@/lib/billing/entitlements';
import { planIncludes } from '@/lib/billing/feature-gate';
import { isSuspended } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import {
  buildAppendRequest, buildColumnReadRequest, buildReadRequest, buildUpdateRequest, isSheetName, isSpreadsheetId, rowFor, sheetsCall, SheetsHttpError,
} from '@/lib/integrations/google-sheets/api';
import { googleSheetsConfig } from '@/lib/integrations/google-sheets/config';
import { forgetAccessToken, sheetsAccessToken } from '@/lib/integrations/google-sheets/connection';
import { dispatchOnce, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { JobHeldError } from '@/lib/jobs/queue';
import { notifyAdsAlert } from '@/lib/notifications/emit';
import { toZonedIso } from '@/lib/time/workspace-time';
import type { MetaLeadField } from './graph';
import { adLeadSheetEnabled, LEAD_SHEET_JOB, leadSheetIntentKey } from './lead-sheet-queue';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type LeadSheetStatus = 'queued' | 'added' | 'skipped' | 'failed' | 'unclear';
/** Why the sheet can not be written. Each has a text under Ads.leads.sheet.reason. */
export type LeadSheetProblem =
  | 'not_connected' | 'no_access' | 'sheet_not_found' | 'tab_not_found' | 'columns_changed' | 'no_room' | 'google_refused' | 'google_unavailable';
export type LeadSheetReason = LeadSheetProblem
  | 'disabled' | 'lead_erased' | 'workspace_suspended' | 'plan_locked' | 'no_rule' | 'rule_disabled' | 'outcome_unknown' | 'error';

/** Nothing was written. `google_unavailable` passes by itself, so the job tries again; the others need a person. */
class SheetProblemError extends Error {
  /** busy: Google's limit of calls a minute (429), so waiting is all it takes. */
  constructor(readonly code: LeadSheetProblem, readonly busy = false) {
    super(`Google Sheet: ${code}`);
    this.name = 'SheetProblemError';
  }
}

// ---------------------------------------------------------------- columns

const ID_COLUMN = 'Lead ID';
const OTHER_COLUMN = 'Other answers';
/** The names the CSV export uses. */
const FIXED_COLUMNS = [ID_COLUMN, 'Lead created at', 'Form', 'Ad', 'Campaign'];
/** Google's limit for one cell. */
const CELL_MAX = 50_000;
const same = (name: string) => name.trim().toLowerCase();

/** Each question's column name by its lower-case key: the question as people see it, with its key when that name is taken. */
export function questionColumns(questions: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const taken = new Set([...FIXED_COLUMNS, OTHER_COLUMN].map(same));
  for (const q of Array.isArray(questions) ? (questions as { key?: unknown; label?: unknown }[]) : []) {
    const key = typeof q?.key === 'string' ? q.key.trim() : '';
    if (!key || out.has(same(key))) continue;
    const label = (typeof q.label === 'string' ? q.label.replace(/\s+/g, ' ').trim() : '') || key;
    const name = taken.has(same(label)) ? `${label} (${key})` : label;
    taken.add(same(name));
    out.set(same(key), name);
  }
  return out;
}

export interface SheetLead {
  leadgenId: string; createdAt: string; formName: string | null; adName: string | null; campaignName: string | null; answers: MetaLeadField[]; questions: unknown;
}

const columnOf = (header: readonly string[], name: string) => header.findIndex((cell) => same(cell) === same(name));

/** The lead's row under the sheet's own header. Null when row 1 no longer starts in column A or misses a column we need. */
export function leadRow(header: readonly string[], lead: SheetLead): string[] | null {
  const idIndex = columnOf(header, ID_COLUMN), otherIndex = columnOf(header, OTHER_COLUMN);
  // Google adds a row under the first column of the table it finds, so an empty A1 would shift every value.
  if (!header[0]?.trim() || idIndex < 0 || otherIndex < 0) return null;
  const names = questionColumns(lead.questions);
  const cells = [{ index: idIndex, value: lead.leadgenId }];
  const used = new Set([idIndex, otherIndex]);
  const other: string[] = [];
  const values: [string, string][] = [
    ['Lead created at', lead.createdAt], ['Form', lead.formName ?? ''], ['Ad', lead.adName ?? ''], ['Campaign', lead.campaignName ?? ''],
    ...lead.answers.map((a): [string, string] => [names.get(same(a.name)) ?? a.name, a.values.join('; ')]),
  ];
  for (const [name, value] of values) {
    if (!value) continue;
    const index = columnOf(header, name);
    if (index < 0 || used.has(index)) other.push(`${name}: ${value}`);
    else {
      used.add(index);
      cells.push({ index, value: value.slice(0, CELL_MAX) });
    }
  }
  cells.push({ index: otherIndex, value: other.join('\n').slice(0, CELL_MAX) });
  return rowFor(cells);
}

// ---------------------------------------------------------------- Google

/** What a fault of a Google call means. Never used for an append whose outcome is unclear. */
function problemOf(accountId: string, error: unknown, refused: LeadSheetProblem): SheetProblemError {
  const status = error instanceof SheetsHttpError ? error.status : 0;
  // A token Google no longer takes: the next attempt asks for a new one, which tells whether access was withdrawn.
  if (status === 401) forgetAccessToken(accountId);
  return new SheetProblemError(status === 403 ? 'no_access' : status === 404 ? 'sheet_not_found' : status === 400 ? refused : 'google_unavailable', status === 429);
}

async function accessToken(accountId: string): Promise<string> {
  const token = await sheetsAccessToken(accountId);
  if (!token.ok) throw new SheetProblemError(token.reason === 'sheets_failed' ? 'google_unavailable' : 'not_connected');
  return token.token;
}

const CONNECTED = (accountId: string) => Prisma.sql`EXISTS(SELECT 1 FROM google_sheets_connections WHERE account_id=${accountId}::uuid AND status='active')`;

type Target = { spreadsheet_id: string; sheet: string };

async function readHeader(accountId: string, token: string, { spreadsheet_id, sheet }: Target): Promise<string[]> {
  try {
    const { values } = await sheetsCall<{ values?: unknown[][] }>(token, buildReadRequest(spreadsheet_id, sheet, 1));
    return (values?.[0] ?? []).map((cell) => String(cell ?? ''));
  } catch (error) {
    throw problemOf(accountId, error, 'tab_not_found');
  }
}

/** Whether the lead's id is anywhere in the ID column, however long the sheet is. */
async function hasLead(accountId: string, token: string, { spreadsheet_id, sheet }: Target, index: number, leadgenId: string): Promise<boolean> {
  try {
    const { values } = await sheetsCall<{ values?: unknown[][] }>(token, buildColumnReadRequest(spreadsheet_id, sheet, index));
    const column = (values?.[0] ?? []).map((cell) => String(cell ?? ''));
    // Without even its own name this is not the ID column, so it does not say that the lead is missing.
    if (same(column[0] ?? '') !== same(ID_COLUMN)) throw new SheetsHttpError(502, 'no_id_column');
    return column.some((cell) => cell.trim() === leadgenId);
  } catch (error) {
    throw problemOf(accountId, error, 'tab_not_found');
  }
}

/** Writes the column names the sheet does not have yet after the last one it has. Repeating it changes nothing. */
async function prepareSheet(accountId: string, target: Target, questions: unknown): Promise<void> {
  const token = await accessToken(accountId);
  const header = await readHeader(accountId, token, target);
  if (header.length && !header[0].trim()) throw new SheetProblemError('columns_changed');
  const missing = [...FIXED_COLUMNS, ...questionColumns(questions).values(), OTHER_COLUMN].filter((name) => columnOf(header, name) < 0);
  if (!missing.length) return;
  try {
    await sheetsCall(token, buildUpdateRequest(target.spreadsheet_id, target.sheet, 1,
      missing.map((value, i) => ({ index: header.length + i, value }))));
  } catch (error) {
    throw problemOf(accountId, error, 'no_room');
  }
}

// ---------------------------------------------------------------- the job

type Settled = { kind: 'settle'; status: Exclude<LeadSheetStatus, 'queued'>; reason: LeadSheetReason | null };
type Plan = Settled | { kind: 'noop' } | { kind: 'write'; target: Target; lead: SheetLead; unclear: boolean };

const asWorker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** What an admin can do about it; a suspended workspace or a smaller plan is not put right in the sheet's settings. */
const ALERT_HELP: Partial<Record<LeadSheetReason, string>> = {
  workspace_suspended: 'No leads are added while the workspace is suspended or closing.',
  plan_locked: 'Your plan does not include Meta ads or exports.',
};

/** Records the result. 'added', 'skipped' and 'failed' are final: a slower second worker never overwrites them. */
async function settleTx(tx: TenantTransaction, accountId: string, leadId: string, status: Settled['status'], reason: LeadSheetReason | null): Promise<void> {
  const [row] = await tx.$queryRaw<{ form_id: string; day: string }[]>`UPDATE meta_lead_sheet_rows SET status=${status}, reason=${reason}, settled_at=now()
    WHERE account_id=${accountId}::uuid AND lead_id=${leadId}::uuid AND status IN ('queued','unclear')
    RETURNING form_id, (now() AT TIME ZONE 'UTC')::date::text AS day`;
  if (row && status === 'failed') await notifyAdsAlert(tx, accountId, {
    title: 'New ad leads are not reaching your Google Sheet',
    body: 'A new lead could not be added to the sheet of its form. The lead is safe in Ads > Leads, where it shows the reason. '
      + ((reason && ALERT_HELP[reason]) ?? 'Open Ads > Forms > Google Sheet to put it right.'),
    // Once a day per form and reason, however many leads come in.
    dedupeKey: `ad-lead-sheet:${row.form_id}:${reason}:${row.day}`,
  });
}

async function intentStatusTx(tx: TenantTransaction, accountId: string, leadId: string): Promise<string | null> {
  const [intent] = await tx.$queryRaw<{ status: string }[]>`
    SELECT status FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${leadSheetIntentKey(leadId)}`}`;
  return intent?.status ?? null;
}

type LeadRow = {
  status: string; leadgen_id: string; form_id: string | null; form_name: string | null; questions: unknown; ad_name: string | null; campaign_name: string | null;
  field_data: MetaLeadField[]; lead_created_at: Date | null; enabled: boolean | null; spreadsheet_id: string | null; sheet: string | null; connected: boolean;
};

async function planTx(tx: TenantTransaction, accountId: string, leadId: string, planAllows: boolean): Promise<Plan> {
  const settle = (status: Settled['status'], reason: LeadSheetReason | null): Settled => ({ kind: 'settle', status, reason });
  const [state] = await tx.$queryRaw<{ status: LeadSheetStatus }[]>`
    SELECT status FROM meta_lead_sheet_rows WHERE account_id=${accountId}::uuid AND lead_id=${leadId}::uuid`;
  if (state?.status !== 'queued' && state?.status !== 'unclear') return { kind: 'noop' };
  const intent = await intentStatusTx(tx, accountId, leadId);
  if (intent === 'accepted') return settle('added', null);
  // Google never confirmed an earlier append. From here on the row is only looked for, whatever else has changed since.
  const unclear = intent === 'unknown' || intent === 'dispatching';
  const stop = (status: 'skipped' | 'failed', reason: LeadSheetReason) => (unclear ? settle('unclear', 'outcome_unknown') : settle(status, reason));

  if (!adLeadSheetEnabled() || !googleSheetsConfig()) return stop('skipped', 'disabled');
  const [lead] = await tx.$queryRaw<LeadRow[]>`
    SELECT l.status, l.leadgen_id, l.form_id, f.name AS form_name, f.questions, l.ad_name, l.campaign_name, l.field_data, l.lead_created_at,
      r.enabled, r.spreadsheet_id, r.sheet, ${CONNECTED(accountId)} AS connected
    FROM meta_leads l LEFT JOIN meta_lead_forms f ON f.account_id=l.account_id AND f.form_id=l.form_id
    LEFT JOIN meta_lead_sheet_rules r ON r.account_id=l.account_id AND r.form_id=l.form_id
    WHERE l.account_id=${accountId}::uuid AND l.id=${leadId}::uuid`;
  if (!lead || lead.status === 'erased') return stop('skipped', 'lead_erased');
  if (!lead.spreadsheet_id || !lead.sheet) return stop('skipped', 'no_rule');
  if (!lead.enabled) return stop('skipped', 'rule_disabled');
  if (await isSuspended(tx, accountId)) return stop('failed', 'workspace_suspended');
  if (!planAllows) return stop('failed', 'plan_locked');
  // Asked here too: this process may still hold an access token from before the account was disconnected.
  if (!lead.connected) return stop('failed', 'not_connected');
  return {
    kind: 'write', unclear, target: { spreadsheet_id: lead.spreadsheet_id, sheet: lead.sheet },
    lead: {
      leadgenId: lead.leadgen_id, createdAt: toZonedIso(lead.lead_created_at, await workspaceTimezone(tx, accountId)), formName: lead.form_name ?? lead.form_id,
      adName: lead.ad_name, campaignName: lead.campaign_name, answers: lead.field_data, questions: lead.questions,
    },
  };
}

/** Google counts calls per minute, so leads over its limit come back spread over the next minutes. */
const busyUntil = () => new Date(Date.now() + 60_000 + Math.random() * 240_000);
/** Waiting for Google's limit costs no attempt for this long after the lead came in; then attempts count, so it ends. */
const BUSY_MAX_HOURS = 24;

/** Handler for meta.lead_sheet, payload { leadId }. Runs inside the job's tenant scope; a repeat never adds a second row. */
export async function handleLeadSheetJob(accountId: string, payload: Record<string, unknown>,
  attempt?: { attempts: number; maxAttempts: number }): Promise<void> {
  const leadId = typeof payload.leadId === 'string' && UUID.test(payload.leadId) ? payload.leadId.toLowerCase() : null;
  if (!leadId) throw new Error('Invalid job identifier');
  const last = !attempt || attempt.attempts >= attempt.maxAttempts;
  try {
    await addLead(accountId, leadId);
  } catch (error) {
    // The intent decides, not the error: one that came after the append must never read as "not added".
    const outcome = await asWorker(accountId, async (tx) => {
      const intent = await intentStatusTx(tx, accountId, leadId);
      if (intent === 'accepted') {
        await settleTx(tx, accountId, leadId, 'added', null);
        return 'added';
      }
      const held = error instanceof SheetProblemError && error.busy && (await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM meta_lead_sheet_rows WHERE account_id=${accountId}::uuid AND lead_id=${leadId}::uuid
          AND created_at > now() - make_interval(hours => ${BUSY_MAX_HOURS}::int)`).length > 0;
      const open = intent === 'unknown' || intent === 'dispatching';
      if (open) await settleTx(tx, accountId, leadId, 'unclear', 'outcome_unknown');
      else if (last && !held) await settleTx(tx, accountId, leadId, 'failed', error instanceof SheetProblemError ? error.code : 'error');
      return held ? 'held' : open ? 'unclear' : 'failed';
    }).catch(() => (error instanceof UncertainDispatchError ? 'unclear' : 'failed')); // the first error is the one to report
    if (outcome === 'added') return;
    if (outcome === 'held') throw new JobHeldError(busyUntil());
    if (outcome !== 'unclear') throw error;
    // The queue never repeats an uncertain send. Repeating this job only looks for the row again, so all but the last attempt may.
    throw last ? new UncertainDispatchError() : new Error('Sheet row not confirmed yet');
  }
}

async function addLead(accountId: string, leadId: string): Promise<void> {
  const planAllows = (await planIncludes(accountId, 'meta_ads')) && (await planIncludes(accountId, 'contact_export'));
  const plan = await asWorker(accountId, (tx) => planTx(tx, accountId, leadId, planAllows));
  if (plan.kind === 'noop') return;
  const settle = (status: Settled['status'], reason: LeadSheetReason | null) => asWorker(accountId, (tx) => settleTx(tx, accountId, leadId, status, reason));
  if (plan.kind === 'settle') return settle(plan.status, plan.reason);

  const { target, lead } = plan;
  try {
    const token = await accessToken(accountId);
    const header = await readHeader(accountId, token, target);
    const row = leadRow(header, lead);
    if (!row) throw new SheetProblemError('columns_changed');
    if (await hasLead(accountId, token, target, columnOf(header, ID_COLUMN), lead.leadgenId)) {
      await asWorker(accountId, async (tx) => {
        await tx.$executeRaw`UPDATE outbound_intents SET status='accepted', result=COALESCE(result,'{}'::jsonb), last_error='Found in the sheet', updated_at=now()
          WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${leadSheetIntentKey(leadId)}`} AND status IN ('unknown','dispatching')`;
        await settleTx(tx, accountId, leadId, 'added', null);
      });
      return;
    }
    if (plan.unclear) throw new UncertainDispatchError();
    let refusal: unknown;
    try {
      // retryRejected: a 'failed' intent of this key is a refusal by Google, so its row was certainly not written.
      await dispatchOnce(accountId, leadSheetIntentKey(leadId), async () => {
        try {
          await sheetsCall(token, buildAppendRequest(target.spreadsheet_id, target.sheet, row));
        } catch (error) {
          if (!(error instanceof SheetsHttpError) || error.status < 400 || error.status >= 500 || error.status === 408) throw error;
          refusal = error;
          throw new NotDispatchedError('Google refused the row');
        }
        return {};
      }, { retryRejected: true });
    } catch (error) {
      throw refusal ? problemOf(accountId, refusal, 'google_refused') : error;
    }
  } catch (error) {
    // With an earlier append still open, a problem only means that we could not look: the outcome stays unclear.
    if (plan.unclear || !(error instanceof SheetProblemError) || error.code === 'google_unavailable') throw error;
    return settle('failed', error.code);
  }
  await settle('added', null);
}

/**
 * Leads whose job is over without a result: its last worker died, or could not reach the database. The 15-minute lead sync
 * runs this. What the intent knows decides; nothing is written to the sheet.
 */
export async function settleLostLeadSheets(accountId: string): Promise<void> {
  await asWorker(accountId, async (tx) => {
    const lost = await tx.$queryRaw<{ lead_id: string; intent: string | null }[]>`
      SELECT r.lead_id::text AS lead_id, i.status AS intent FROM meta_lead_sheet_rows r
      LEFT JOIN outbound_intents i ON i.account_id=r.account_id AND i.idempotency_key=${`${accountId}:${leadSheetIntentKey('')}`} || r.lead_id
      WHERE r.account_id=${accountId}::uuid AND r.status IN ('queued','unclear')
        AND NOT (r.status='unclear' AND COALESCE(i.status IN ('unknown','dispatching'), false))
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id=r.account_id AND j.type=${LEAD_SHEET_JOB}
          AND j.status IN ('pending','running') AND j.payload->>'leadId'=r.lead_id::text)
      ORDER BY r.created_at LIMIT 200`;
    for (const { lead_id, intent } of lost) {
      if (intent === 'accepted') await settleTx(tx, accountId, lead_id, 'added', null);
      else if (intent === 'unknown' || intent === 'dispatching') await settleTx(tx, accountId, lead_id, 'unclear', 'outcome_unknown');
      else await settleTx(tx, accountId, lead_id, 'failed', 'error');
    }
  });
}

// ---------------------------------------------------------------- rules (settings)

export interface LeadSheetRuleDto {
  formId: string;
  enabled: boolean;
  spreadsheetId: string;
  sheet: string;
  /** Why the newest settled lead of this form is not in the sheet; null when it is, or when there was none yet. */
  problem: LeadSheetReason | null;
}

export interface LeadSheetSettings { connected: boolean; rules: LeadSheetRuleDto[] }

export const LeadSheetRuleBody = z.object({
  formId: z.string().regex(/^\d{1,32}$/),
  enabled: z.boolean(),
  spreadsheetId: z.string().refine(isSpreadsheetId),
  sheet: z.string().refine(isSheetName),
});
export type LeadSheetRuleInput = z.infer<typeof LeadSheetRuleBody>;

export class LeadSheetRuleError extends Error {
  constructor(public readonly code: 'form_not_found' | LeadSheetProblem) {
    super(code);
    this.name = 'LeadSheetRuleError';
  }
}

export async function leadSheetSettings(tx: TenantTransaction, accountId: string): Promise<LeadSheetSettings> {
  const [google] = await tx.$queryRaw<{ connected: boolean }[]>`
    SELECT ${CONNECTED(accountId)} AS connected`;
  const rules = await tx.$queryRaw<LeadSheetRuleDto[]>`
    SELECT r.form_id AS "formId", r.enabled, r.spreadsheet_id AS "spreadsheetId", r.sheet,
      (SELECT CASE WHEN x.status IN ('failed','unclear') THEN x.reason END FROM meta_lead_sheet_rows x
        WHERE x.account_id=r.account_id AND x.form_id=r.form_id AND x.settled_at >= r.updated_at ORDER BY x.settled_at DESC LIMIT 1) AS problem
    FROM meta_lead_sheet_rules r WHERE r.account_id=${accountId}::uuid ORDER BY r.form_id`;
  return { connected: google.connected, rules };
}

type Actor = TenantContext & { userId: string };

/**
 * Creates or replaces one form's rule. Admin only (RLS too); switching it on also needs what the CSV export of leads needs,
 * which the route checks. A rule that is on is saved only after Google showed the sheet and took the column names.
 */
export async function saveLeadSheetRule(actor: Actor, input: LeadSheetRuleInput): Promise<LeadSheetSettings> {
  const { accountId, userId } = actor;
  const questions = await withTenant(actor, async (tx) => {
    await requireFeature(tx, accountId, 'meta_ads');
    if (input.enabled) await requireFeature(tx, accountId, 'contact_export');
    const [form] = await tx.$queryRaw<{ questions: unknown }[]>`
      SELECT questions FROM meta_lead_forms WHERE account_id=${accountId}::uuid AND form_id=${input.formId}
      UNION ALL SELECT '[]'::jsonb FROM meta_leads WHERE account_id=${accountId}::uuid AND form_id=${input.formId} LIMIT 1`;
    if (!form) throw new LeadSheetRuleError('form_not_found');
    if (input.enabled && !(await tx.$queryRaw<{ connected: boolean }[]>`SELECT ${CONNECTED(accountId)} AS connected`)[0].connected) throw new LeadSheetRuleError('not_connected');
    return form.questions;
  });
  if (input.enabled) {
    try {
      // Never inside a transaction: up to three calls to Google.
      await prepareSheet(accountId, { spreadsheet_id: input.spreadsheetId, sheet: input.sheet }, questions);
    } catch (error) {
      throw error instanceof SheetProblemError ? new LeadSheetRuleError(error.code) : error;
    }
  }
  return withTenant(actor, async (tx) => {
    // Meta's times have whole seconds. enabled_at moves only when the rule is switched on, so older leads are never copied.
    await tx.$executeRaw`
      INSERT INTO meta_lead_sheet_rules AS r(account_id,form_id,enabled,spreadsheet_id,sheet,enabled_at)
      VALUES(${accountId}::uuid,${input.formId},${input.enabled},${input.spreadsheetId},${input.sheet},CASE WHEN ${input.enabled} THEN date_trunc('second', now()) END)
      ON CONFLICT(account_id,form_id) DO UPDATE SET enabled=EXCLUDED.enabled, spreadsheet_id=EXCLUDED.spreadsheet_id, sheet=EXCLUDED.sheet,
        enabled_at=CASE WHEN EXCLUDED.enabled AND NOT r.enabled THEN EXCLUDED.enabled_at ELSE r.enabled_at END, updated_at=now()`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,${userId}::uuid,'meta_leads.sheet_rule',${input.formId},${JSON.stringify({ formId: input.formId, enabled: input.enabled })}::jsonb)`;
    return leadSheetSettings(tx, accountId);
  });
}

/** Removes one form's rule; a job already queued settles 'no_rule'. The sheet itself is left alone. False when there was none. */
export async function deleteLeadSheetRule(tx: TenantTransaction, { accountId, userId }: Pick<Actor, 'accountId' | 'userId'>, formId: string): Promise<boolean> {
  const deleted = await tx.$executeRaw`DELETE FROM meta_lead_sheet_rules WHERE account_id=${accountId}::uuid AND form_id=${formId}`;
  if (!deleted) return false;
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${accountId}::uuid,${userId}::uuid,'meta_leads.sheet_rule_delete',${formId},${JSON.stringify({ formId })}::jsonb)`;
  return true;
}
