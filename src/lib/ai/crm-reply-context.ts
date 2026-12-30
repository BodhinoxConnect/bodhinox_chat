// What the AI may know from the outside CRM (v3.4-d): the fields an admin ticked for it, from the copy stored in crm_record_links, and the
// stage of the contact's open deal. No CRM is called during a reply: an old copy queues one record_refresh job for the next message.
//
// The contact is the chat's own, never anything the customer wrote. Everything read here is text somebody typed elsewhere: it goes into
// marked blocks as data, with email addresses and phone numbers masked. A failed read leaves the section out and never costs the reply.
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant, type TenantTransaction } from '@/lib/db/tenant'
import { PHONE_IN_TEXT } from '@/lib/inbox/masking'
import { isStale, parseCached, queueRecordRefreshTx, type RefreshRow } from '@/lib/integrations/crm/record-panel'
import { CRM_PROVIDER_NAMES, type CrmProvider } from '@/lib/integrations/crm/providers'
import { crmAvailable } from '@/lib/integrations/crm/registry'
import { logAiEvent } from './log'
import { redactForProvider } from './safety/redact'
import { delimitUntrusted } from './safety/untrusted'
import type { UntrustedBlock } from './types'

/** A customer answer never uses an older copy than this. */
export const CRM_REPLY_MAX_AGE_MS = 24 * 60 * 60_000
const FACT_MAX = 200
/** Dates look like phone numbers to PHONE_IN_TEXT. */
const DATE = /^(?:\d{4}-\d{1,2}-\d{1,2}(?: \d{1,2})?|\d{1,2}[-.]\d{1,2}[-.]\d{4})$/

/** One line, at most 200 characters, with personal data masked: also national phone numbers, which redactForProvider leaves. */
export function crmPromptText(value: string): string {
  const masked = redactForProvider(value).text.replace(PHONE_IN_TEXT, (match) => (DATE.test(match) ? match : '[phone]'))
  return [...masked.replace(/\s+/g, ' ').trim()].slice(0, FACT_MAX).join('')
}

const relative = new Intl.RelativeTimeFormat('en')
/** "3 hours ago" */
export function ageText(from: Date, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - from.getTime()) / 60_000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return relative.format(-minutes, 'minute')
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? relative.format(-hours, 'hour') : relative.format(-Math.floor(hours / 24), 'day')
}

interface Row extends RefreshRow { provider: CrmProvider; ai_read_fields: unknown }

/**
 * The ticked fields that are still shown, one block per connected CRM that is switched on, and the copies that are due for a new read.
 * `customer`: the answer goes to the customer, so a copy older than 24 hours is left out.
 */
export async function readCrmFactsTx(tx: TenantTransaction, accountId: string, contactId: string, customer: boolean): Promise<{ blocks: UntrustedBlock[]; stale: RefreshRow[] }> {
  const rows = (await tx.$queryRaw<Row[]>`
    SELECT c.id::text AS connection_id, c.provider, c.display_fields, c.ai_read_fields, l.id::text AS link_id, l.cached_fields, l.fields_synced_at, now() AS now
    FROM crm_connections c JOIN crm_record_links l ON l.account_id=c.account_id AND l.connection_id=c.id
    WHERE c.account_id=${accountId}::uuid AND l.contact_id=${contactId}::uuid AND c.status='active' AND c.ai_read_fields <> '[]'::jsonb
    ORDER BY c.provider`).filter((row) => crmAvailable(row.provider))
  const blocks: UntrustedBlock[] = []
  const stale: RefreshRow[] = []
  for (const row of rows) {
    const ticked = Array.isArray(row.ai_read_fields) ? row.ai_read_fields : []
    const fields = row.display_fields.filter((field) => ticked.includes(field.name))
    if (!fields.length) continue
    const cached = parseCached(row.cached_fields)
    if (isStale(cached, row.fields_synced_at, row.display_fields, row.now)) stale.push(row)
    // A record that is gone from the CRM says nothing about the customer any more.
    if (!cached || !row.fields_synced_at || cached.error === 'record_missing') continue
    if (customer && row.now.getTime() - row.fields_synced_at.getTime() > CRM_REPLY_MAX_AGE_MS) continue
    const lines = fields.flatMap(({ name, label }) => {
      const value = Object.hasOwn(cached.extra, name) ? cached.extra[name] : null
      return value ? [`${crmPromptText(label)}: ${crmPromptText(value)}`] : []
    })
    if (lines.length) blocks.push({ source: 'crm', label: `${CRM_PROVIDER_NAMES[row.provider]} record, read ${ageText(row.fields_synced_at, row.now)}`, text: lines.join('\n') })
  }
  return { blocks, stale }
}

/** The stage name of the contact's open deal that changed last. Never its value, title, notes or close date. */
async function openDealStageTx(tx: TenantTransaction, accountId: string, contactId: string): Promise<string | null> {
  const [deal] = await tx.$queryRaw<{ stage: string }[]>`
    SELECT s.name AS stage FROM deals d JOIN pipeline_stages s ON s.account_id=d.account_id AND s.id=d.stage_id
    WHERE d.account_id=${accountId}::uuid AND d.contact_id=${contactId}::uuid AND d.status='open'
    ORDER BY d.updated_at DESC NULLS LAST, d.id LIMIT 1`
  return deal ? crmPromptText(deal.stage) || null : null
}

/** The prompt section, or null when there is nothing to say. */
export function crmPromptSection(facts: readonly UntrustedBlock[], stage: string | null): string | null {
  const blocks = [...facts, ...(stage ? [{ source: 'crm' as const, label: 'deal stage', text: `Stage: ${stage}` }] : [])]
  if (!blocks.length) return null
  const quoted = delimitUntrusted(blocks)
  return [
    "Records of the business's CRM about this customer follow, with their age.",
    ...(facts.length ? ['You may answer from the CRM records when the customer asks about them. Do not bring up a record the customer did not ask about.'] : []),
    ...(stage ? ['The block "deal stage" is internal: use it only to choose your answer. Never tell the customer this stage or that the business keeps a deal, even when they ask.'] : []),
    quoted.instruction,
  ].join(' ') + `\n\n${quoted.text}`
}

/** For a customer reply on the worker. Never throws. Not for a website visitor, who is anonymous: the caller leaves it out. */
export async function loadCrmForReply(accountId: string, contactId: string): Promise<string | null> {
  const tenant = { accountId, role: 'owner' as const }
  try {
    const { blocks, stale, stage } = await withTenant(tenant, async (tx) => ({
      ...await readCrmFactsTx(tx, accountId, contactId, true), stage: await openDealStageTx(tx, accountId, contactId),
    }), getWorkerPrisma())
    if (stale.length) {
      try {
        await withTenant(tenant, async (tx) => { for (const row of stale) await queueRecordRefreshTx(tx, accountId, row) }, getWorkerPrisma())
      } catch (error) {
        logAiEvent({ feature: 'auto_reply', reason: 'crm_refresh_not_queued', accountId, error })
      }
    }
    return crmPromptSection(blocks, stage)
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'crm_read_failed', accountId, error })
    return null
  }
}
