/**
 * Handlers for Meta's template-lifecycle webhook events.
 *
 * Meta delivers three template-related webhook fields, each with a
 * different `value` shape:
 *
 *   - message_template_status_update      — APPROVED / REJECTED / PAUSED / etc.
 *   - message_template_quality_update     — GREEN / YELLOW / RED quality score
 *   - message_template_components_update  — Meta auto-modified the template
 *   - template_category_update            — Meta will change / changed the category
 *
 * The route handler at /api/whatsapp/webhook receives every change and
 * delegates here when `change.field` starts with `message_template_`.
 *
 * ─── Setup requirement (out-of-band) ──────────────────────────────
 * These fields are NOT subscribed to by default. In Meta App Dashboard
 * → WhatsApp → Configuration → Webhooks, you must explicitly toggle
 * each of the three fields above. There is no API to do this for
 * Cloud API apps — it's a one-time manual step per app. Until that's
 * done, status updates only land via the manual "Sync from Meta"
 * button (the legacy fallback, intentionally preserved).
 *
 * ─── Multi-tenant note ────────────────────────────────────────────
 * `meta_template_id` is globally unique per WABA — the lookup doesn't
 * filter by user_id. If two tenants somehow ended up with the
 * same id (impossible in practice, but a theoretical race during
 * cross-tenant moves), the handler updates both rows and logs a
 * warning so operators can investigate.
 *
 * ─── Unknown templates (issue #534) ───────────────────────────────
 * A template created directly in Meta Business Manager has no local
 * row until someone presses "Sync from Meta", so its status / quality
 * events used to match 0 rows and be dropped. Both handlers now fall
 * back to creating a stub row: the WABA id on the webhook entry
 * resolves the owning account via `whatsapp_config.waba_id`, and the
 * stub carries the identity (name / language / meta_template_id) plus
 * whatever the event told us (status, rejection reason, quality
 * score). Components are NOT known at this point — `body_text` is
 * stored as '' (the same placeholder the sync route uses for a
 * body-less template) and "Sync from Meta" backfills them, matching
 * the stub on (account_id, name, language).
 *
 * ─── Status history ───────────────────────────────────────────────
 * Every status or quality write (including a stub insert and the
 * retry after a unique violation) appends a 'webhook' row to
 * template_status_events for each template it touched, via
 * template-events (worker connection, the row's own account). An event
 * that changes nothing relative to the latest one is not recorded.
 *
 * ─── Statuses the app does not know (backlog 70 a) ───────────────
 * FLAGGED, LOCKED, UNARCHIVED, LIMIT_EXCEEDED or a new one
 * changes nothing on the template: the history gets a line with Meta's
 * word and one template sync is queued (at most one an hour per
 * workspace), which reads the real status. REINSTATED is stored as
 * APPROVED, ARCHIVED and DELETED as DISABLED with that word as the
 * reason. DELETED for a template with no row here adds none: it may
 * be one that was just deleted in this app.
 *
 * ─── Meta's recommendation (backlog 70 a) ─────────────────────────
 * With TEMPLATE_HELP_ENABLED on, `rejection_info` is kept in the
 * history below the reason code. It can quote the template, so it is
 * never logged and never sent on.
 *
 * ─── Approval (v1.3-b) ────────────────────────────────────────────
 * An APPROVED row starts the campaigns waiting for that template and
 * alerts the team (notifications/template-approved), only while
 * TEMPLATE_APPROVAL_AUTOSEND_ENABLED is on. A stub has no campaigns.
 */

import type { DataClient } from '@/lib/data/types'
import { isDeletedAtMeta, normalizeMetaCategory, statusFromMeta } from './template-status-normalize'
import { normalizeRejectionReason, recordTemplateEvents } from './template-events'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'
import { notifyTemplateCategory, notifyTemplateRejected } from '@/lib/notifications/emit'
import { handleTemplatesApproved } from '@/lib/notifications/template-approved'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'
import { campaignCategoryPauseEnabled } from '@/lib/broadcasts/category-pause-flag'
import { CATEGORY_CHANGED_JOB } from '@/lib/broadcasts/workspace-pause'
import { enqueueJob } from '@/lib/jobs/queue'
import { haltCampaigns, templateUnavailable } from './send-refusals'
import { templateTtlEnabled } from './template-ttl'
import { templateHelpEnabled } from './template-help-flag'
import { queueTemplateSync } from './template-sync-job'
import { metaEnum } from './waba-webhooks'

const TEMPLATE_WEBHOOK_FIELDS = new Set([
  'message_template_status_update',
  'message_template_quality_update',
  'message_template_components_update',
  'template_category_update',
])

export function isTemplateWebhookField(field: string): boolean {
  return TEMPLATE_WEBHOOK_FIELDS.has(field)
}

interface TemplateStatusUpdateValue {
  event?: string
  message_template_id?: string | number
  message_template_name?: string
  message_template_language?: string
  reason?: string
  /** The category Meta reviewed it as; it can differ from the one submitted. */
  message_template_category?: string
  /** Only for a rejection with INVALID_FORMAT. */
  rejection_info?: { reason?: unknown; recommendation?: unknown } | null
}

interface TemplateQualityUpdateValue {
  message_template_id?: string | number
  message_template_name?: string
  message_template_language?: string
  previous_quality_score?: string
  new_quality_score?: string
}

interface TemplateComponentsUpdateValue {
  message_template_id?: string | number
  message_template_name?: string
  message_template_language?: string
}

export interface TemplateWebhookChange {
  field: string
  value: unknown
  /**
   * `entry.id` from the webhook envelope — for template events this is
   * the WABA id. Optional so existing callers / tests keep working;
   * without it an unknown template can only be logged, not stubbed.
   */
  wabaId?: string
  /** `entry.time` (Unix seconds), to tell repeated category changes apart. */
  entryTime?: unknown
}

interface TemplateCategoryUpdateValue {
  message_template_id?: string | number
  message_template_name?: string
  new_category?: string
  previous_category?: string
  /** Only on the advance notice: the category Meta will move the template to. */
  correct_category?: string
  /** Only on the advance notice: when it will (Unix seconds). */
  category_update_timestamp?: number
}

/** `body_text` is NOT NULL; the sync route uses '' for a body-less template too. */
const STUB_BODY_TEXT = ''
const DEFAULT_TEMPLATE_LANGUAGE = 'en_US'
/** Postgres unique_violation — the row appeared between our UPDATE and INSERT. */
const PG_UNIQUE_VIOLATION = '23505'
/** Columns the status history needs back from every template write. */
const EVENT_COLUMNS = 'id,account_id,status,rejection_reason,quality_score'

type TemplateEventRow = {
  id?: unknown
  account_id?: unknown
  status?: unknown
  rejection_reason?: unknown
  quality_score?: unknown
}

const textOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** A Meta WABA id; anything else is ignored rather than put in a filter. */
const validWabaId = (v: string | undefined): string | undefined =>
  v && /^\d{1,32}$/.test(v) ? v : undefined

/**
 * UPDATE the template rows for `metaTemplateId`, limited to the event's
 * WABA when it is known: a workspace with numbers in several WABAs must
 * not have another WABA's rows touched. Rows with no WABA yet (created
 * before the column existed, or by a path that did not set it) still
 * match and are stamped with this WABA.
 */
function updateTemplates(
  db: DataClient,
  fields: Record<string, unknown>,
  metaTemplateId: string,
  wabaId: string | undefined,
  columns: string,
) {
  const query = db
    .from('message_templates')
    .update(wabaId ? { ...fields, waba_id: wabaId } : fields)
    .eq('meta_template_id', metaTemplateId)
  return (wabaId ? query.or(`waba_id.eq.${wabaId},waba_id.is.null`) : query).select(columns)
}

/**
 * Meta drops a template's delivery time limit when it moves the template to another category. Run before
 * the new category is stored: only rows still in another category match, so a repeated webhook never clears
 * a limit set since. Off with its switch; a failure is logged, and the next template sync corrects the limit.
 */
async function clearTtlOnCategoryChange(
  db: DataClient,
  category: string,
  metaTemplateId: string,
  wabaId: string | undefined,
): Promise<void> {
  if (!templateTtlEnabled()) return
  const query = db
    .from('message_templates')
    .update({ message_send_ttl_seconds: null })
    .eq('meta_template_id', metaTemplateId)
    .neq('category', category)
  const { error } = await (wabaId ? query.or(`waba_id.eq.${wabaId},waba_id.is.null`) : query)
  if (error) console.error('[template-webhook] clearing the delivery time limit failed for meta_template_id', metaTemplateId, error.message)
}

/**
 * Append a 'webhook' status event for each template row the event
 * touched, in that row's own account, on the worker connection.
 * Rows whose state matches their latest event are skipped there.
 */
async function recordWebhookEvents(rows: TemplateEventRow[], advice: string | null = null): Promise<void> {
  for (const row of rows) {
    if (typeof row.id !== 'string' || typeof row.account_id !== 'string') continue
    if (typeof row.status !== 'string' || !row.status) continue
    await recordTemplateEvents(
      { accountId: row.account_id, role: 'owner' },
      [
        {
          templateId: row.id,
          status: row.status,
          reason: advice ? `${textOrNull(row.rejection_reason) ?? ''}\n${advice}` : textOrNull(row.rejection_reason),
          qualityScore: textOrNull(row.quality_score),
          source: 'webhook',
        },
      ],
      { worker: true },
    )
  }
}

/**
 * Dispatch a single change record to the matching handler. Returns
 * silently on unrecognised fields — the caller already pre-filtered
 * via isTemplateWebhookField, but treat unknown values as no-ops
 * defensively in case Meta adds new template fields later.
 */
export async function handleTemplateWebhookChange(
  change: TemplateWebhookChange,
  // DataClient typed loosely — the webhook route lazy-initialises
  // the admin client and exposes it as `any`. Type as the generic
  // DataClient here so this module is testable in isolation.
  db: DataClient,
): Promise<void> {
  const wabaId = validWabaId(change.wabaId)
  switch (change.field) {
    case 'message_template_status_update':
      await handleStatusUpdate(
        change.value as TemplateStatusUpdateValue,
        db,
        wabaId,
      )
      return
    case 'message_template_quality_update':
      await handleQualityUpdate(
        change.value as TemplateQualityUpdateValue,
        db,
        wabaId,
      )
      return
    case 'message_template_components_update':
      handleComponentsUpdate(
        change.value as TemplateComponentsUpdateValue,
      )
      return
    case 'template_category_update':
      await handleCategoryUpdate(
        (change.value ?? {}) as TemplateCategoryUpdateValue,
        db,
        wabaId,
        typeof change.entryTime === 'number' && Number.isFinite(change.entryTime) ? change.entryTime : null,
      )
      return
  }
}

/**
 * Meta recategorised a template. Two shapes: an advance notice
 * (correct_category + category_update_timestamp: the template is still in
 * new_category and moves later) changes nothing and tells owners and admins
 * when it will move; the completed change (previous_category -> new_category)
 * stores the new category on this WABA's rows, tells them and (S11, with its switch on) queues
 * the job that pauses its campaigns where the workspace asked for that. Marketing,
 * utility and authentication messages are priced differently, so both matter.
 * An unknown template is left to "Sync from Meta", like the other handlers.
 */
async function handleCategoryUpdate(
  value: TemplateCategoryUpdateValue,
  db: DataClient,
  wabaId: string | undefined,
  entryTime: number | null,
): Promise<void> {
  const metaTemplateId = value.message_template_id !== undefined ? String(value.message_template_id) : null
  const upcoming = normalizeMetaCategory(value.correct_category)
  const current = normalizeMetaCategory(value.new_category)
  if (!metaTemplateId || !(upcoming ?? current)) {
    console.warn('[template-webhook] category update missing message_template_id or category')
    return
  }
  const eventKey = String(entryTime ?? value.category_update_timestamp ?? 'unknown')
  if (upcoming) {
    const query = db.from('message_templates').select('id,account_id,name').eq('meta_template_id', metaTemplateId)
    const { data, error } = await (wabaId ? query.or(`waba_id.eq.${wabaId},waba_id.is.null`) : query)
    if (error) {
      console.error('[template-webhook] category notice lookup failed for meta_template_id', metaTemplateId, error.message)
      return
    }
    const when = typeof value.category_update_timestamp === 'number' && value.category_update_timestamp > 0
      ? new Date(value.category_update_timestamp * 1000) : null
    for (const row of (data ?? []) as Record<string, unknown>[])
      await notifyTemplateCategory(row, { from: current, to: upcoming, effectiveAt: when, eventKey })
    return
  }
  await clearTtlOnCategoryChange(db, current!, metaTemplateId, wabaId)
  const { data, error } = await updateTemplates(db, { category: current }, metaTemplateId, wabaId, 'id,account_id,name')
  if (error) {
    console.error('[template-webhook] category update failed for meta_template_id', metaTemplateId, error.message)
    return
  }
  if (!data || data.length === 0) {
    console.warn(`[template-webhook] category update for unknown template meta_template_id ${metaTemplateId}, WABA ${wabaId ?? 'unknown'}; run "Sync from Meta".`)
    return
  }
  const previous = normalizeMetaCategory(value.previous_category)
  for (const row of data as Record<string, unknown>[]) {
    // Meta repeats a webhook with the same content: one job per change, never queued again, so a resumed campaign stays resumed.
    if (campaignCategoryPauseEnabled() && previous !== current)
      await enqueueJob(CATEGORY_CHANGED_JOB, { templateId: row.id }, {
        tenantId: String(row.account_id), dedupeKey: `category-changed:${row.id}:${previous ?? ''}:${current}:${eventKey}`,
      })
    await notifyTemplateCategory(row, { from: previous, to: current!, effectiveAt: null, eventKey })
  }
}

/** What Meta says is wrong with a rejected template and how to fix it, one line each; null when it does not say or the help is off. */
function rejectionAdvice(status: string, info: TemplateStatusUpdateValue['rejection_info']): string | null {
  if (status !== 'REJECTED' || !templateHelpEnabled()) return null
  const lines = [info?.reason, info?.recommendation].flatMap((v) => (typeof v === 'string' && v.trim() ? [v.trim().replace(/\s+/g, ' ')] : []))
  return lines.length ? lines.join('\n') : null
}

/**
 * A report whose status the app does not know: the template stays as it is, its history names Meta's word, and a sync reads the
 * real status. When that cannot be queued the daily sync does it: a second try of the delivery would apply its other, by then
 * older, reports again.
 */
async function handleUnknownStatus(event: string, metaTemplateId: string, wabaId: string | undefined, db: DataClient): Promise<void> {
  const query = db.from('message_templates').select(EVENT_COLUMNS).eq('meta_template_id', metaTemplateId)
  const { data, error } = await (wabaId ? query.or(`waba_id.eq.${wabaId},waba_id.is.null`) : query)
  if (error) throw new Error('Template lookup for a status report failed')
  const rows = (data ?? []) as TemplateEventRow[]
  await recordWebhookEvents(rows.map((row) => ({ ...row, rejection_reason: metaEnum(event) ?? 'UNKNOWN' })))
  let owners: { account_id?: unknown }[] = rows
  if (!rows.length && wabaId) {
    const configs = await db.from('whatsapp_config').select('account_id').eq('waba_id', wabaId)
    if (configs.error) throw new Error('Workspace lookup for a status report failed')
    owners = (configs.data ?? []) as { account_id?: unknown }[]
  }
  for (const accountId of new Set(owners.map((row) => row.account_id)))
    if (typeof accountId === 'string')
      await queueTemplateSync(accountId).catch(() => console.error('[template-webhook] queueing a sync failed'))
}

async function handleStatusUpdate(
  value: TemplateStatusUpdateValue,
  db: DataClient,
  wabaId: string | undefined,
): Promise<void> {
  const metaTemplateId =
    value.message_template_id !== undefined
      ? String(value.message_template_id)
      : null
  if (!metaTemplateId || !value.event) {
    console.warn(
      '[template-webhook] status update missing message_template_id or event',
    )
    return
  }

  const status = statusFromMeta(value.event)
  if (!status) return handleUnknownStatus(value.event, metaTemplateId, wabaId, db)
  const category = normalizeMetaCategory(value.message_template_category)

  // Persist the rejection reason on REJECTED — that's the only event
  // where Meta sends a human-readable explanation. Clear it on any
  // other status flip so the UI doesn't show a stale REJECTED banner
  // after Meta re-approves a resubmitted template. Same normalisation
  // as the sync route, so a sync after this webhook sees no change.
  const update: Record<string, unknown> = {
    status,
    rejection_reason: normalizeRejectionReason(status, value.reason, value.event),
    submission_error: null,
    // Stored before the approval step below, which compares it with the category a waiting campaign was set up on.
    ...(category ? { category } : {}),
  }

  const advice = rejectionAdvice(status, value.rejection_info)

  if (category) await clearTtlOnCategoryChange(db, category, metaTemplateId, wabaId)
  const { data, error } = await updateTemplates(db, update, metaTemplateId, wabaId, `${EVENT_COLUMNS},name,language`)

  if (error) {
    console.error(
      '[template-webhook] status update failed for meta_template_id',
      metaTemplateId,
      error.message,
    )
    return
  }
  if (!data || data.length === 0) {
    if (isDeletedAtMeta(value.event)) return
    await createStubForUnknownTemplate({
      kind: 'status update',
      metaTemplateId,
      name: value.message_template_name,
      language: value.message_template_language,
      wabaId,
      fields: update,
      retryUpdate: () => updateTemplates(db, update, metaTemplateId, wabaId, EVENT_COLUMNS),
      advice,
      db,
    })
    return
  }
  if (data.length > 1) {
    console.warn(
      `[template-webhook] status update matched ${data.length} rows for meta_template_id ${metaTemplateId} — investigate.`,
    )
  }
  await recordWebhookEvents(data as TemplateEventRow[], advice)
  for (const row of data as Record<string, unknown>[]) {
    // Owners and admins hear about a rejection once per rejection (never throws).
    await notifyTemplateRejected(row)
    await pauseCampaignsOnTemplate(row)
    if (row.status === 'APPROVED') await handleTemplatesApproved(row.account_id as string, [row.id as string])
    await dispatchWebhookEvent(db, row.account_id as string, 'template.status_updated', {
      template_id: row.id,
      name: row.name,
      language: row.language,
      status: row.status,
      rejection_reason: row.rejection_reason ?? null,
    })
  }
}

/**
 * A template Meta paused, disabled or rejected: campaigns still sending it pause (reason
 * template_unavailable) instead of failing every remaining recipient; Resume continues them once the
 * template is usable again. Never throws, like the rest of this handler's side effects.
 */
async function pauseCampaignsOnTemplate(row: Record<string, unknown>): Promise<void> {
  const accountId = row.account_id
  if (typeof accountId !== 'string' || typeof row.name !== 'string' || !templateUnavailable({ status: textOrNull(row.status) })) return
  try {
    await withTenant({ accountId, role: 'owner' }, (tx) => haltCampaigns(tx, accountId, {
      reason: 'template_unavailable', templateName: row.name as string, templateLanguage: textOrNull(row.language),
    }), getWorkerPrisma())
  } catch {
    console.error('[template-webhook] pausing campaigns for an unavailable template failed', { templateId: row.id })
  }
}

async function handleQualityUpdate(
  value: TemplateQualityUpdateValue,
  db: DataClient,
  wabaId: string | undefined,
): Promise<void> {
  const metaTemplateId =
    value.message_template_id !== undefined
      ? String(value.message_template_id)
      : null
  if (!metaTemplateId) {
    console.warn(
      '[template-webhook] quality update missing message_template_id:',
      value,
    )
    return
  }

  const raw = value.new_quality_score
  const score =
    raw && ['GREEN', 'YELLOW', 'RED'].includes(raw.toUpperCase())
      ? (raw.toUpperCase() as 'GREEN' | 'YELLOW' | 'RED')
      : null

  const update = { quality_score: score }
  const runUpdate = () => updateTemplates(db, update, metaTemplateId, wabaId, EVENT_COLUMNS)

  const { data, error } = await runUpdate()

  if (error) {
    console.error(
      '[template-webhook] quality update failed for meta_template_id',
      metaTemplateId,
      error.message,
    )
    return
  }
  if (!data || data.length === 0) {
    // A quality event carries no status. Leave `status` to the column
    // default (DRAFT) rather than guessing APPROVED — Meta does score
    // PAUSED templates too. "Sync from Meta" fixes it up.
    await createStubForUnknownTemplate({
      kind: 'quality update',
      metaTemplateId,
      name: value.message_template_name,
      language: value.message_template_language,
      wabaId,
      fields: update,
      retryUpdate: runUpdate,
      db,
    })
    return
  }
  await recordWebhookEvents(data as TemplateEventRow[])
}

interface StubParams {
  /** For log lines — 'status update' | 'quality update'. */
  kind: string
  metaTemplateId: string
  name: string | undefined
  language: string | undefined
  wabaId: string | undefined
  /** Event-derived columns (status / rejection_reason / quality_score). */
  fields: Record<string, unknown>
  /** Re-runs the original UPDATE if the INSERT loses a race. */
  retryUpdate: () => PromiseLike<{
    data: TemplateEventRow[] | null
    error: { message: string } | null
  }>
  /** Meta's recommendation for a rejection, for the history. */
  advice?: string | null
  db: DataClient
}

/**
 * 0-row fallback shared by the status and quality handlers: resolve
 * the tenant from the WABA id and insert a stub `message_templates`
 * row so the event isn't lost. Every early-return path logs the WABA
 * id so an operator can tell which tenant needs a "Sync from Meta".
 *
 * NOTE: the sync itself is not triggered here. Its logic lives inside
 * the POST handler of /api/whatsapp/templates/sync (behind
 * requireRole('admin') and the caller's session), so there is nothing
 * reusable from a webhook context without refactoring that route.
 * The stub is enough for the status / quality to show up in the UI;
 * components arrive on the next manual sync.
 */
async function createStubForUnknownTemplate(p: StubParams): Promise<void> {
  const { kind, metaTemplateId, name, wabaId, db } = p
  const where = `meta_template_id ${metaTemplateId} (${name ?? 'unnamed'}), WABA ${wabaId ?? 'unknown'}`

  if (!wabaId) {
    console.warn(
      `[template-webhook] ${kind} for unknown template ${where} — no WABA id on the webhook entry, cannot resolve the account; run "Sync from Meta".`,
    )
    return
  }
  if (!name) {
    console.warn(
      `[template-webhook] ${kind} for unknown template ${where} — event has no message_template_name, cannot create a stub row; run "Sync from Meta".`,
    )
    return
  }

  const { data: configs, error: configError } = await db
    .from('whatsapp_config')
    .select('account_id, user_id, is_default')
    .eq('waba_id', wabaId)

  if (configError) {
    console.error(
      `[template-webhook] ${kind} for unknown template ${where} — whatsapp_config lookup failed:`,
      configError.message,
    )
    return
  }
  // Several numbers of one workspace can share a WABA; only a WABA
  // shared by several workspaces is ambiguous.
  const rows = (configs ?? []) as { account_id: string; user_id: string; is_default?: boolean }[]
  const accounts = new Set(rows.map((row) => row.account_id))
  if (accounts.size !== 1) {
    console.warn(
      `[template-webhook] ${kind} for unknown template ${where} — ${accounts.size === 0 ? 'no' : accounts.size} workspaces match that WABA id; not creating a stub. Run "Sync from Meta" for the owning account.`,
    )
    return
  }

  const config = rows.find((row) => row.is_default) ?? rows[0]
  // account_id is tenancy; user_id is the NOT NULL audit FK — the
  // config owner, same convention the webhook uses for inbound writes.
  // `category` and `status` fall back to their column defaults unless
  // the event supplied them (status events do, quality events don't).
  // The id is chosen here so the stub's first status event can be
  // recorded without reading the row back.
  const stub = {
    id: crypto.randomUUID(),
    account_id: config.account_id,
    user_id: config.user_id,
    meta_template_id: metaTemplateId,
    waba_id: wabaId,
    name,
    language: p.language || DEFAULT_TEMPLATE_LANGUAGE,
    body_text: STUB_BODY_TEXT,
    ...p.fields,
  }

  const { error: insertError } = await db
    .from('message_templates')
    .insert(stub)

  if (!insertError) {
    console.info(
      `[template-webhook] ${kind} for unknown template ${where} — created stub row for account ${config.account_id}; run "Sync from Meta" to backfill components.`,
    )
    await recordWebhookEvents([
      {
        id: stub.id,
        account_id: config.account_id,
        // Quality events leave status to the column default.
        status: p.fields.status ?? 'DRAFT',
        rejection_reason: p.fields.rejection_reason,
        quality_score: p.fields.quality_score,
      },
    ], p.advice)
    return
  }

  if ((insertError as { code?: string }).code !== PG_UNIQUE_VIOLATION) {
    console.error(
      `[template-webhook] ${kind} for unknown template ${where} — stub insert failed:`,
      insertError.message,
    )
    return
  }

  // Unique violation: either a concurrent sync/webhook just created the
  // row, or the account already has a local (user_id, name, language)
  // row that isn't linked to this meta_template_id. Retry the original
  // UPDATE once — it covers the first case; the second still needs a
  // sync and is logged as such.
  const { data, error } = await p.retryUpdate()
  if (error) {
    console.error(
      `[template-webhook] ${kind} for unknown template ${where} — retry after unique violation failed:`,
      error.message,
    )
    return
  }
  if (!data || data.length === 0) {
    console.warn(
      `[template-webhook] ${kind} for unknown template ${where} — a local row with the same name/language exists but is not linked to this meta_template_id; run "Sync from Meta" to link it.`,
    )
    return
  }
  await recordWebhookEvents(data, p.advice)
}

/**
 * Meta auto-modified the template (typically a category reclassification
 * — e.g. Marketing → Utility after content review).
 *
 * For v1 we just log and let the user pull updated components via the
 * existing "Sync from Meta" button — persisting Meta's modified
 * components without showing the user would silently change what they
 * thought they submitted. A future PR could mark the row with a
 * "Meta modified this template" banner.
 */
function handleComponentsUpdate(value: TemplateComponentsUpdateValue): void {
  console.info(
    '[template-webhook] components updated by Meta for template',
    value.message_template_id,
    value.message_template_name,
    '— run "Sync from Meta" in Settings to pull the new components.',
  )
}
