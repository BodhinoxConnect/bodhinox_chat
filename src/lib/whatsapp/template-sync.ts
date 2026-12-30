/**
 * Sync message templates from Meta into the local message_templates table: the "Sync from Meta"
 * button (POST /api/whatsapp/templates/sync) and the daily scheduled sync (whatsapp.template_sync job)
 * share this.
 *
 * The local catalog stores Meta's status enum verbatim (APPROVED /
 * PENDING / REJECTED / PAUSED / DISABLED / IN_APPEAL / PENDING_DELETION)
 * so the edit / resubmit / delete flows can distinguish recoverable
 * states (PAUSED) from terminal ones (DISABLED) and so webhook events
 * land 1:1 without a translation table.
 *
 * Locally-created templates (no Meta counterpart) are NOT deleted —
 * they remain visible so the user can notice drift and clean up.
 *
 * Every WABA is fetched before anything is written, so a Meta error leaves the table as it was.
 * Access tokens are decrypted only for the Meta call and never logged.
 */
import type { DataClient } from '@/lib/data/types'
import type { TenantContext } from '@/lib/db/tenant'
import { callHoursEnabled } from '@/lib/whatsapp/calling/flag'
import { decrypt } from '@/lib/whatsapp/encryption'
import { WHATSAPP_GRAPH_BASE } from '@/lib/whatsapp/graph-version'
import { templateTtlEnabled, ttlFromMeta } from '@/lib/whatsapp/template-ttl'
import { templateOneTapEnabled } from '@/lib/whatsapp/template-organise-flag'
import { productTemplatesEnabled } from '@/lib/whatsapp/product-templates'
import { isAuthSupportedApp } from '@/lib/whatsapp/template-validators'
import { isDeletedAtMeta, statusFromMeta } from '@/lib/whatsapp/template-status-normalize'
import { metaEnum } from '@/lib/whatsapp/waba-webhooks'
import {
  normalizeRejectionReason,
  recordTemplateEvents,
  type TemplateStatusEventInput,
} from '@/lib/whatsapp/template-events'
import { handleTemplatesApproved } from '@/lib/notifications/template-approved'
import type { SenderConfigRow } from '@/lib/whatsapp/sender-config'
import type {
  AuthTemplateOptions,
  CarouselCard,
  LimitedTimeOffer,
  TemplateButton,
  TemplateKind,
  TemplateSampleValues,
} from '@/types'

/** Each Meta page request, like the other Graph calls (lib/whatsapp/meta-api.ts). */
const META_PAGE_TIMEOUT_MS = 15_000
const PAGE_CAP = 20

/** Meta answered a page with an error status; nothing was written. */
export class TemplateSyncMetaError extends Error {
  constructor(
    readonly httpStatus: number,
    /** Meta's own error message, when its body carried one. */
    readonly metaMessage: string | null,
  ) {
    super(metaMessage ?? `Meta API returned ${httpStatus}`)
    this.name = 'TemplateSyncMetaError'
  }
}

export interface TemplateSyncResult {
  total: number
  inserted: number
  updated: number
  errors: { name: string; language: string; message: string }[]
  truncated: boolean
}

interface MetaButton {
  type: string
  text: string
  url?: string
  phone_number?: string
  example?: string[] | string
  otp_type?: string
  /** One-tap login codes (v3.1-d); the two top-level app fields are Meta's form before supported_apps. */
  autofill_text?: string
  supported_apps?: { package_name?: string; signature_hash?: string }[]
  package_name?: string
  signature_hash?: string
}

interface MetaTemplateComponent {
  type: string
  text?: string
  format?: string
  buttons?: MetaButton[]
  example?: {
    header_text?: string[]
    header_handle?: string[]
    body_text?: string[][]
  }
  /** CAROUSEL: each card carries its own HEADER / BODY / BUTTONS. */
  cards?: { components?: MetaTemplateComponent[] }[]
  /** LIMITED_TIME_OFFER */
  limited_time_offer?: { text?: string; has_expiration?: boolean }
  /** AUTHENTICATION BODY / FOOTER */
  add_security_recommendation?: boolean
  code_expiration_minutes?: number
}

interface MetaTemplate {
  id: string
  name: string
  language: string
  status: string
  category: string
  components?: MetaTemplateComponent[]
  quality_score?: { score?: string } | string
  rejected_reason?: string
  message_send_ttl_seconds?: number | null
}

function normalizeCategory(
  meta: string,
): 'Marketing' | 'Utility' | 'Authentication' {
  const upper = meta.toUpperCase()
  if (upper === 'UTILITY') return 'Utility'
  if (upper === 'AUTHENTICATION') return 'Authentication'
  return 'Marketing'
}

function normalizeQualityScore(
  raw: MetaTemplate['quality_score'],
): 'GREEN' | 'YELLOW' | 'RED' | null {
  const score =
    typeof raw === 'string' ? raw : raw?.score ? String(raw.score) : null
  if (!score) return null
  const upper = score.toUpperCase()
  return upper === 'GREEN' || upper === 'YELLOW' || upper === 'RED'
    ? (upper as 'GREEN' | 'YELLOW' | 'RED')
    : null
}

export function parseButtons(metaButtons: MetaButton[] | undefined): TemplateButton[] {
  if (!metaButtons?.length) return []
  const out: TemplateButton[] = []
  for (const b of metaButtons) {
    switch (b.type?.toUpperCase()) {
      case 'QUICK_REPLY':
        out.push({ type: 'QUICK_REPLY', text: b.text })
        break
      case 'URL':
        out.push({
          type: 'URL',
          text: b.text,
          url: b.url ?? '',
          example: Array.isArray(b.example) ? b.example[0] : b.example,
        })
        break
      case 'PHONE_NUMBER':
        out.push({
          type: 'PHONE_NUMBER',
          text: b.text,
          phone_number: b.phone_number ?? '',
        })
        break
      case 'COPY_CODE':
        out.push({
          type: 'COPY_CODE',
          text: b.text,
          example: Array.isArray(b.example) ? b.example[0] ?? '' : b.example ?? '',
        })
        break
      case 'VOICE_CALL':
        // left-a: kept only while the call button is switched on, dropped as before otherwise.
        if (callHoursEnabled()) out.push({ type: 'VOICE_CALL', text: b.text ?? '' })
        break
      // OTP, FLOW, etc — out of scope for v1; drop silently.
    }
  }
  return out
}

function extractSampleValues(
  body: MetaTemplateComponent | undefined,
  header: MetaTemplateComponent | undefined,
): TemplateSampleValues | null {
  // Meta returns body_text as a 2D array — one row per example set.
  // We take the first row (most templates have exactly one).
  const bodySample = body?.example?.body_text?.[0]
  const headerSample = header?.example?.header_text
  if (!bodySample?.length && !headerSample?.length) return null
  const sv: TemplateSampleValues = {}
  if (bodySample?.length) sv.body = bodySample
  if (headerSample?.length) sv.header = headerSample
  return sv
}

function findComponent(
  components: MetaTemplateComponent[] | undefined,
  type: string,
): MetaTemplateComponent | undefined {
  return (components ?? []).find((c) => c.type?.toUpperCase() === type)
}

function parseCard(card: { components?: MetaTemplateComponent[] }): CarouselCard | null {
  const header = findComponent(card.components, 'HEADER')
  const body = findComponent(card.components, 'BODY')
  const format = header?.format?.toUpperCase()
  if (format !== 'IMAGE' && format !== 'VIDEO') return null
  const bodySample = body?.example?.body_text?.[0]
  return {
    header_type: format === 'IMAGE' ? 'image' : 'video',
    header_handle: header?.example?.header_handle?.[0],
    body_text: body?.text ?? '',
    ...(bodySample?.length ? { sample_values: { body: bodySample } } : {}),
    buttons: parseButtons(findComponent(card.components, 'BUTTONS')?.buttons),
  }
}

/**
 * The template kind and its kind-specific fields, read from Meta's
 * components. Authentication templates map to the authentication kind
 * only for the OTP types this app builds: copy code, and one-tap
 * while its switch is on (v3.1-d). Other OTP types stay standard rows
 * with the Authentication category, as before.
 */
function parseKind(t: MetaTemplate, oneTap = templateOneTapEnabled()): {
  template_kind: TemplateKind
  cards: CarouselCard[] | null
  auth_options: AuthTemplateOptions | null
  lto: LimitedTimeOffer | null
} {
  const none = { cards: null, auth_options: null, lto: null }
  const carousel = findComponent(t.components, 'CAROUSEL')
  if (carousel?.cards?.length) {
    const cards = carousel.cards.map(parseCard)
    if (cards.every((c): c is CarouselCard => c !== null)) {
      return { ...none, template_kind: 'carousel', cards }
    }
  }
  const offer = findComponent(t.components, 'LIMITED_TIME_OFFER')?.limited_time_offer
  if (offer?.text) {
    return {
      ...none,
      template_kind: 'limited_time_offer',
      lto: { text: offer.text, has_expiration: offer.has_expiration === true },
    }
  }
  // Backlog 75. A template for one or several products cannot be sent without them, so it is never stored as a normal one, with
  // the switch off too. The full catalogue one can be: only one first seen with the switch on gets the new kind (see the update below).
  const types = new Set(findComponent(t.components, 'BUTTONS')?.buttons?.map((b) => b.type?.toUpperCase()))
  if (types.has('SPM') || findComponent(t.components, 'HEADER')?.format?.toUpperCase() === 'PRODUCT') return { ...none, template_kind: 'product' }
  if (types.has('MPM')) return { ...none, template_kind: 'product_list' }
  if (types.has('CATALOG') && productTemplatesEnabled()) return { ...none, template_kind: 'catalog' }
  const otp = findComponent(t.components, 'BUTTONS')?.buttons?.find(
    (b) => b.type?.toUpperCase() === 'OTP',
  )
  const otpType = otp?.otp_type?.toUpperCase()
  if (t.category.toUpperCase() === 'AUTHENTICATION' && otp && (otpType === 'COPY_CODE' || (oneTap && otpType === 'ONE_TAP'))) {
    const body = findComponent(t.components, 'BODY')
    const footer = findComponent(t.components, 'FOOTER')
    const options: AuthTemplateOptions = { otp_type: otpType }
    if (body?.add_security_recommendation) options.add_security_recommendation = true
    if (footer?.code_expiration_minutes) options.code_expiration_minutes = footer.code_expiration_minutes
    if (otp.text) options.button_text = otp.text
    if (otpType === 'ONE_TAP') {
      if (otp.autofill_text) options.autofill_text = otp.autofill_text
      const apps = otp.supported_apps?.length ? otp.supported_apps : [{ package_name: otp.package_name, signature_hash: otp.signature_hash }]
      const valid = apps.filter(isAuthSupportedApp).map(({ package_name, signature_hash }) => ({ package_name, signature_hash }))
      if (valid.length) options.supported_apps = valid
    }
    return { ...none, template_kind: 'authentication', auth_options: options }
  }
  return { ...none, template_kind: 'standard' }
}

const isCatalogOrNormal = (kind: unknown) => kind === 'catalog' || kind === 'standard'

/**
 * A stored one-tap login code whose answer from Meta does not read as one keeps its kind and settings, so it keeps sending
 * (Meta does not say how it lists the button it created). Runs with the switch off too: templates made while it was on.
 */
function keepOneTap(
  row: ReturnType<typeof parseKind> & { category: string },
  stored: { template_kind?: unknown; auth_options?: unknown },
): { template_kind?: TemplateKind; auth_options?: AuthTemplateOptions; buttons?: null } {
  const options = stored.auth_options as AuthTemplateOptions | null | undefined
  if (stored.template_kind !== 'authentication' || options?.otp_type !== 'ONE_TAP' || row.category !== 'Authentication') return {}
  // The code button lives in auth_options; one listed as a plain URL button must not be stored next to it.
  if (row.template_kind !== 'authentication') return { template_kind: 'authentication', auth_options: options, buttons: null }
  if (row.auth_options?.otp_type === 'ONE_TAP' && !row.auth_options.supported_apps?.length && options.supported_apps)
    return { auth_options: { ...row.auth_options, supported_apps: options.supported_apps } }
  return {}
}

/**
 * Meta's components carry only each card's header handle, never the
 * workspace media URL every carousel send needs. When the synced row is
 * still the same carousel (same card count, same header type per card),
 * keep the media each stored card already has instead of dropping it.
 */
function keepCardMedia(
  parsed: CarouselCard[] | null,
  stored: unknown,
): CarouselCard[] | null {
  if (!parsed || !Array.isArray(stored) || stored.length !== parsed.length) return parsed
  return parsed.map((card, i) => {
    const prev = stored[i] as Partial<CarouselCard> | null
    return prev &&
      prev.header_type === card.header_type &&
      typeof prev.header_media_url === 'string' &&
      prev.header_media_url
      ? { ...card, header_media_url: prev.header_media_url }
      : card
  })
}

export interface SyncTemplatesArgs {
  /** The tenant-scoped data client (the admin's request client, or the worker's for the job). */
  db: DataClient
  accountId: string
  /** Audit user written on each row: the admin who pressed Sync, or the number's owner for the job. */
  userId: string
  /** One connected number per WABA to fetch with (lib/whatsapp/template-number listTemplateWabaNumbers). */
  wabaNumbers: SenderConfigRow[]
  /** Graph API base URL including the version (lib/whatsapp/graph-version by default). */
  apiBase?: string
  /** Where the status history is recorded (the request's tenant, or the worker's owner scope). */
  events: { context: TenantContext; worker?: boolean }
}

/**
 * Fetch every WABA's templates from Meta, then upsert them by (account, name, language) and record
 * status history. Throws TemplateSyncMetaError for a Meta error status and the fetch's own error for a
 * timeout, before anything is written.
 */
export async function syncTemplatesFromMeta(args: SyncTemplatesArgs): Promise<TemplateSyncResult> {
  const { db, accountId, userId, wabaNumbers, apiBase = WHATSAPP_GRAPH_BASE } = args
  const metaTemplates: (MetaTemplate & { waba_id: string; ttl_read: boolean })[] = []
  let truncated = false

  for (const config of wabaNumbers) {
    const wabaId = config.waba_id as string
    const wabaTemplates: MetaTemplate[] = []
    const accessToken = decrypt(config.access_token)
    const firstUrl = `${apiBase}/${wabaId}/message_templates?limit=100&fields=id,name,language,status,category,components,quality_score,rejected_reason`
    // Whether this WABA's answer carries the delivery time limit (lib/whatsapp/template-ttl.ts).
    let readTtl = templateTtlEnabled()
    let nextUrl: string | null = readTtl ? `${firstUrl},message_send_ttl_seconds` : firstUrl
    let pageCount = 0

    while (nextUrl && pageCount < PAGE_CAP) {
      pageCount++
      const metaRes: Response = await fetch(nextUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
        // Also bounds reading the body below. Nothing is written before every page loads, so a retry is safe.
        signal: AbortSignal.timeout(META_PAGE_TIMEOUT_MS),
      })

      // Meta refuses the whole request for a field it does not return: read this WABA once more without it,
      // and leave the stored limits as they are.
      if (metaRes.status === 400 && readTtl && pageCount === 1) {
        readTtl = false
        nextUrl = firstUrl
        pageCount = 0
        continue
      }

      if (!metaRes.ok) {
        let metaErr: string | null = null
        try {
          const body = await metaRes.json()
          if (body?.error?.message) metaErr = body.error.message
        } catch {
          // response wasn't JSON — keep the fallback
        }
        throw new TemplateSyncMetaError(metaRes.status, metaErr)
      }

      const metaBody: {
        data?: MetaTemplate[]
        paging?: { next?: string }
      } = await metaRes.json()
      if (metaBody.data) wabaTemplates.push(...metaBody.data)
      nextUrl = metaBody.paging?.next ?? null
    }
    if (nextUrl !== null) truncated = true
    // No template names the field: Meta may not return it at all, so absent does not mean "default". Keep the stored limits.
    const ttlRead = readTtl && wabaTemplates.some((tpl) => 'message_send_ttl_seconds' in tpl)
    for (const tpl of wabaTemplates) metaTemplates.push({ ...tpl, waba_id: wabaId, ttl_read: ttlRead })
  }

  let inserted = 0
  let updated = 0
  const errors: { name: string; language: string; message: string }[] = []
  const events: TemplateStatusEventInput[] = []
  /** Templates Meta itself calls approved; one that only kept its stored status is not among them. */
  const approved: string[] = []

  for (const t of metaTemplates) {
    const body = (t.components ?? []).find((c) => c.type === 'BODY')
    const header = (t.components ?? []).find((c) => c.type === 'HEADER')
    const footer = (t.components ?? []).find((c) => c.type === 'FOOTER')
    const buttons = (t.components ?? []).find((c) => c.type === 'BUTTONS')

    const parsedButtons = parseButtons(buttons?.buttons)
    const sampleValues = extractSampleValues(body, header)

    const headerFormat = header?.format?.toUpperCase()
    const headerType =
      headerFormat === 'TEXT' ||
      headerFormat === 'IMAGE' ||
      headerFormat === 'VIDEO' ||
      headerFormat === 'DOCUMENT' ||
      headerFormat === 'LOCATION'
        ? headerFormat.toLowerCase()
        : null

    // Null: a status the app does not know. A stored template keeps its own then; one seen for the first time is "In review".
    const known = statusFromMeta(t.status)
    const status = known ?? 'PENDING'
    const qualityScore = normalizeQualityScore(t.quality_score)
    // Meta reports 'NONE' (or nothing) unless the template is rejected;
    // shared with the webhook so both store the same value.
    const rejectionReason = normalizeRejectionReason(status, t.rejected_reason, t.status)

    const row = {
      // Account tenancy + user audit, same split as the submit
      // route. account_id is NOT NULL on message_templates
      // post-017, so an INSERT without it errors.
      account_id: accountId,
      user_id: userId,
      name: t.name,
      category: normalizeCategory(t.category),
      language: t.language,
      header_type: headerType,
      header_content: header?.text ?? null,
      header_handle: header?.example?.header_handle?.[0] ?? null,
      body_text: body?.text ?? '',
      footer_text: footer?.text ?? null,
      buttons: parsedButtons.length ? parsedButtons : null,
      sample_values: sampleValues,
      ...parseKind(t),
      status,
      meta_template_id: t.id,
      quality_score: qualityScore,
      rejection_reason: rejectionReason,
      waba_id: t.waba_id,
      // Left out of one template while others in the WABA have it: its default applies.
      ...(t.ttl_read ? { message_send_ttl_seconds: ttlFromMeta(t.message_send_ttl_seconds) } : {}),
      updated_at: new Date().toISOString(),
    }

    const { data: existing, error: lookupErr } = await db
      .from('message_templates')
      .select('id,template_kind,cards,waba_id,category,auth_options,body_text,status,meta_template_id')
      .eq('account_id', accountId)
      .eq('name', t.name)
      .eq('language', t.language)
      .maybeSingle()

    if (lookupErr) {
      errors.push({
        name: t.name,
        language: t.language,
        message: lookupErr.message,
      })
      continue
    }

    // A template deleted at Meta is not added, and says nothing about a newer one with the same name.
    if (isDeletedAtMeta(t.status) && existing?.meta_template_id !== t.id) continue

    // (name, language) is unique per workspace: a same-named template in
    // another WABA is reported, never written over the stored one.
    if (existing?.waba_id && existing.waba_id !== t.waba_id) {
      errors.push({
        name: t.name,
        language: t.language,
        message: 'A template with this name and language already exists in another WhatsApp Business account',
      })
      continue
    }

    if (existing?.id) {
      // Unknown status: the stored one is not written at all, so a report that lands meanwhile is not undone. A draft with
      // the same name exists at Meta now, so it is not a draft any more.
      const kept = !known && existing.status && existing.status !== 'DRAFT' ? (existing.status as string) : null
      const update = {
        ...row,
        ...(row.template_kind === 'carousel' && existing.template_kind === 'carousel' ? { cards: keepCardMedia(row.cards, existing.cards) } : {}),
        ...keepOneTap(row, existing),
        // Backlog 75: a template with the "View catalog" button keeps the kind it has, with the switch on or off. A normal one may
        // be in use in flows, rules and campaigns that chose no products; one of the new kind has campaigns that did. A row without a
        // body is the placeholder of a status event that came before the first sync: its kind is only the column's default.
        ...(existing.body_text !== '' && isCatalogOrNormal(existing.template_kind) && isCatalogOrNormal(row.template_kind)
          && t.components?.some((c) => c.buttons?.some((b) => b.type?.toUpperCase() === 'CATALOG')) ? { template_kind: existing.template_kind } : {}),
        // Meta drops the limit when it moves the template to another category, and this answer could not say so.
        ...(templateTtlEnabled() && !t.ttl_read && existing.category !== row.category ? { message_send_ttl_seconds: null } : {}),
      }
      if (kept) {
        delete (update as Partial<typeof row>).status
        delete (update as Partial<typeof row>).rejection_reason
      }
      const { error: updErr } = await db
        .from('message_templates')
        .update(update)
        .eq('id', existing.id)
      if (updErr) {
        errors.push({
          name: t.name,
          language: t.language,
          message: updErr.message,
        })
      } else {
        updated++
        if (known === 'APPROVED') approved.push(existing.id)
        events.push({
          templateId: existing.id,
          status: kept ?? status,
          // The history names the status Meta gave; the stored one stays.
          reason: known ? rejectionReason : metaEnum(t.status),
          qualityScore,
          source: 'sync',
        })
      }
    } else {
      const { data: created, error: insErr } = await db
        .from('message_templates')
        .insert(row)
        .select('id')
        .single()
      if (insErr) {
        errors.push({
          name: t.name,
          language: t.language,
          message: insErr.message,
        })
      } else {
        inserted++
        if (created?.id) {
          if (known === 'APPROVED') approved.push(created.id)
          events.push({
            templateId: created.id,
            status,
            reason: rejectionReason,
            qualityScore,
            source: 'sync',
          })
        }
      }
    }
  }

  // Recorded in bounded chunks; unchanged templates are skipped
  // against their latest recorded event.
  await recordTemplateEvents(args.events.context, events, args.events.worker ? { worker: true } : undefined)
  // Backstop for a missed approval webhook: starts waiting campaigns and alerts (off with its switch; never throws).
  await handleTemplatesApproved(accountId, approved, { recentOnly: true })

  return { total: metaTemplates.length, inserted, updated, errors, truncated }
}
