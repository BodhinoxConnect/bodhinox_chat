// What an AI agent may send besides plain text (v1.5-d, AI_RICH_REPLIES_ENABLED plus the agent's own switch).
//
//   the allowed list   ai_agent_assets: up to 10 saved messages and approved templates per agent, chosen by an admin.
//   loadRichContext    what one reply may use, read once before the prompt, with short ids (A1, A2, ...).
//                      v1.5-e (AI_MEDIA_REPLIES_ENABLED too): also ai_agent_files, pictures and documents of the media
//                      library, in the same list of 10; a reply may also send a shop product's photo (customer-context.ts).
//   planReply          turns the model's action into one exact message, or null for the plain text.
//                      v1.5-f (AI_SELLING_ENABLED and the agent's `selling`): product cards and a cart link, planned
//                      in reply-commerce.ts from the shop items the context gave this reply (S1 to S6).
//                      v1.5-g (AI_ORDER_TAKING_ENABLED and the agent's order_max_minor): an order with a payment link.
//
// The model only picks a short id or writes labels. Template names, languages, payloads, links and button ids come from
// the database or are made here, a file's address never leaves the server, and an allowed message is read and checked again right before it is sent: a member may
// have edited the saved message, Meta may have paused the template, or an admin may have taken it off the list. The
// owner's own words (links included) are sent unchanged, except (left-c) that a saved message's customer details
// ({{first_name|there}}: AI_FILL_VARIABLES) are filled from the contact when it is sent; one that has no value and no
// fallback stops the message, and the plain text goes. Nothing here sends.
//
// RLS: every member reads the list; admins write it (checked here first); the worker reads. Every query runs inside
// withTenant with an explicit account_id. Logs and audit rows carry codes and counts, never content.

import { Prisma, type PrismaClient } from '@prisma/client'
import { z } from 'zod'
import { hasMinRole } from '@/lib/auth/roles'
import { automationTemplateRefusal } from '@/lib/automations/template-check'
import { requireFeature } from '@/lib/billing/entitlements'
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant'
import { INTERACTIVE_LIMITS } from '@/lib/whatsapp/interactive-limits'
import { validateInteractivePayload, type InteractiveMessagePayload } from '@/lib/whatsapp/interactive'
import { cleanFilename, MEDIA_LIBRARY_BUCKET, mediaKindOf } from '@/lib/inbox/media-library'
import { fillQuickReplyVariables, quickReplyTokens, type QuickReplyVariable, type QuickReplyVariableContext } from '@/lib/inbox/quick-reply-variables'
import { mediaObjectUrl } from '@/lib/storage/client'
import { isMessageTemplate } from '@/lib/whatsapp/template-row-guard'
import { templateSendNeeds } from '@/lib/whatsapp/template-send-params'
import type { MessageTemplate } from '@/types'
import { databaseAdmin } from './admin-client'
import { defuseUntrustedText } from './agent-profile'
import { AGENT_QUICK_REPLIES_MAX, AGENT_QUICK_REPLY_TITLE_MAX, AgentError, isAgentId } from './agents'
import { guardCustomerText, type UrlAllowlist } from './assist/guards'
import { PHOTO_TYPES, productPhotoLive, type ProductPhoto, type SellItem } from './customer-context'
import { logAiEvent } from './log'
import { richReplyRule, type ReplyAction } from './reply-actions'
import type { CommerceMessage } from '@/lib/commerce/catalog-send'
import type { StorefrontAddress } from '@/lib/commerce/storefront'
import { chosenItems, isCommerceAction, planCommerceReply } from './reply-commerce'
import { aiMediaRepliesEnabled, aiOrderTakingEnabled, aiRichRepliesEnabled, aiSellingEnabled } from './rich-replies-flag'
import { checkOutputClaims } from './safety/claims'
import { hasUncoveredScript } from './safety/sensitive'

export const MAX_AGENT_ASSETS = 10
export const ASSET_WHEN_MAX = 200
const PREVIEW_CHARS = 160
const SAYS_CHARS = 120
const MAX_AVAILABLE_SAVED = 100
const MAX_AVAILABLE_TEMPLATES = 200
/** WhatsApp's limit for a caption. A longer answer goes as text only: one AI turn is one message. */
const CAPTION_MAX = 1024

/** 'media' is a picture and 'document' any other file, both from the media library (v1.5-e). */
export type AssetKind = 'saved_message' | 'template' | 'media' | 'document'
export type AssetProblem = 'not_approved' | 'needs_values' | 'needs_media' | 'separate_media' | 'blocked_wording' | 'unavailable'
  | 'file_missing' | 'unsupported_file'

/** A saved message, template or file this workspace has, whether or not it is on a list. */
export interface AssetOption {
  kind: AssetKind
  ref_id: string
  name: string
  /** A template's Meta category (it decides the price); null for the others. */
  category: string | null
  preview: string
}

export interface AgentAssetView extends AssetOption {
  id: string
  when_to_use: string
  /** Why the AI does not send it now; null when it does. */
  problem: AssetProblem | null
}

export interface AgentAssetList {
  assets: AgentAssetView[]
  max: number
  /** What an admin can still add; absent for other members. */
  available?: AssetOption[]
  /** Present, and true, only while the AI may send files: the editor offers the media library. */
  files_available?: true
}

/** One message as the database has it now. `data`: the template row, the quick reply's kind and payload, or the file's FileData. */
export interface StoredAsset { kind: AssetKind; ref_id: string; title: string | null; data: unknown }

interface FileData { content_type: string; bucket: string; object_key: string; deleted: boolean; in_library: boolean }

const isFileKind = (kind: AssetKind): kind is 'media' | 'document' => kind === 'media' || kind === 'document'

interface SavedMessageData { kind?: unknown; interactive_payload?: unknown }

const savedPayload = (asset: Pick<StoredAsset, 'data'>): InteractiveMessagePayload | null => {
  const row = asset.data as SavedMessageData | null
  return row?.kind === 'interactive' && validateInteractivePayload(row.interactive_payload).ok
    ? row.interactive_payload as InteractiveMessagePayload : null
}

const optionTitles = (payload: InteractiveMessagePayload): string[] => payload.kind === 'buttons'
  ? payload.buttons.map((b) => b.title) : payload.sections.flatMap((s) => s.rows.map((r) => r.title))

const blockedWording = (parts: readonly (string | null | undefined)[]) => checkOutputClaims(parts.filter(Boolean).join('\n')).blocked

/**
 * Any {{...}} in the message: {{1}}, but also Meta's named {{customer_name}}, which templateSendNeeds does not report. Nothing fills these in here,
 * so the customer would read them as written.
 */
const hasPlaceholder = (parts: unknown): boolean => JSON.stringify(parts ?? null).includes('{{')

/** left-c: the customer details filled into a saved message the AI sends (never a custom field or an agent's name). */
const AI_FILL_VARIABLES: readonly QuickReplyVariable[] = ['first_name', 'name', 'phone', 'email', 'company', 'city', 'business_name']

type TextParts = Pick<InteractiveMessagePayload, 'header' | 'body' | 'footer'>
const textParts = ({ header, body, footer }: TextParts) => [header, body, footer].filter((part): part is string => !!part)

/** Whether a saved message has a {{...}} the AI cannot fill: outside its header, text and footer, or not one of AI_FILL_VARIABLES. */
function hasUnfillable(payload: InteractiveMessagePayload): boolean {
  if (hasPlaceholder({ ...payload, header: undefined, body: undefined, footer: undefined })) return true
  // Custom fields (none loaded), unknown names and broken tokens are left as written by the fill.
  return textParts(payload).some((part) => fillQuickReplyVariables(part, {}).includes('{{')
    || quickReplyTokens(part).some((token) => !(AI_FILL_VARIABLES as readonly string[]).includes(token.key)))
}

/** The saved message with this customer's details, or null when one has no value and no fallback, or the result cannot be sent. */
function filledPayload(payload: InteractiveMessagePayload, fill: QuickReplyVariableContext | null | undefined): InteractiveMessagePayload | null {
  const parts = textParts(payload)
  if (!hasPlaceholder(parts)) return payload
  if (!fill) return null
  if (parts.some((part) => quickReplyTokens(part).some((token) => !token.fallback && !fillQuickReplyVariables(`{{${token.key}}}`, fill)))) return null
  const filled = { ...payload, body: fillQuickReplyVariables(payload.body, fill),
    ...(payload.header ? { header: fillQuickReplyVariables(payload.header, fill) } : {}),
    ...(payload.footer ? { footer: fillQuickReplyVariables(payload.footer, fill) } : {}) } as InteractiveMessagePayload
  return validateInteractivePayload(filled).ok && !blockedWording(textParts(filled)) ? filled : null
}

/** Why the AI may not send this message, or null. Used when listing, when adding and right before a send. */
export function assetProblem(asset: Pick<StoredAsset, 'kind' | 'data'>): AssetProblem | null {
  if (isFileKind(asset.kind)) {
    const file = asset.data as FileData | null
    if (!file || file.deleted) return 'file_missing'
    const type = file.content_type.split(';')[0].trim().toLowerCase()
    return PHOTO_TYPES.includes(type) || mediaKindOf(type) === 'document' ? null : 'unsupported_file'
  }
  if (asset.kind === 'saved_message') {
    const payload = savedPayload(asset)
    if (!payload) return 'unavailable'
    if (hasUnfillable(payload)) return 'needs_values'
    // WhatsApp gets these as a message of their own before the buttons, and one AI reply is one message.
    if (payload.media && (payload.media.type === 'location' || payload.kind === 'list')) return 'separate_media'
    const rows = payload.kind === 'list' ? [payload.button_label, ...payload.sections.flatMap((s) => [s.title, ...s.rows.map((r) => r.description)])] : []
    return blockedWording([payload.header, payload.body, payload.footer, ...optionTitles(payload), ...rows]) ? 'blocked_wording' : null
  }
  const template = asset.data
  // Without a stored language the sender could pick another copy of the same name.
  if (!isMessageTemplate(template) || !template.language) return 'unavailable'
  if (template.status !== 'APPROVED') return 'not_approved'
  // A WhatsApp form button needs a form session made for this contact before the send; the AI makes none.
  if ((template.buttons ?? []).some((b) => b.type === 'FLOW')) return 'unavailable'
  const needs = templateSendNeeds(template)
  if (needs.kind !== 'standard' || needs.location) return 'unavailable'
  if (needs.bodyVars.length || needs.headerVarCount || needs.urlButtons.length || needs.couponButtons.length
    || hasPlaceholder([template.header_content, template.body_text, template.footer_text, template.buttons])) return 'needs_values'
  if (automationTemplateRefusal(template)) return 'unavailable'
  if (['image', 'video', 'document'].includes(template.header_type ?? '') && !template.header_media_url) return 'needs_media'
  return blockedWording([template.header_type === 'text' ? template.header_content : null, template.body_text, template.footer_text,
    ...(template.buttons ?? []).map((b) => b.text)]) ? 'blocked_wording' : null
}

const bodyOf = (asset: Pick<StoredAsset, 'kind' | 'data'>): string => {
  const row = asset.data as (SavedMessageData & { body_text?: unknown }) | null
  const body = asset.kind === 'template' ? row?.body_text : (row?.interactive_payload as { body?: unknown } | null | undefined)?.body
  return typeof body === 'string' ? body : ''
}

/** The words for the prompt and for a reply that goes as text: a customer detail reads as its fallback, never as {{...}}. */
const plainBodyOf = (asset: Pick<StoredAsset, 'kind' | 'data'>): string => {
  const body = bodyOf(asset)
  return asset.kind === 'saved_message' && body.includes('{{') ? fillQuickReplyVariables(body, {}).replace(/[ \t]+([,.!?])/g, '$1').trim() : body
}

const nameOf = (asset: StoredAsset): string => {
  const language = asset.kind === 'template' ? (asset.data as Partial<MessageTemplate> | null)?.language : null
  return `${asset.title ?? ''}${language ? ` (${language})` : ''}`
}

const toOption = (asset: StoredAsset): AssetOption => ({
  kind: asset.kind, ref_id: asset.ref_id, name: nameOf(asset),
  category: asset.kind === 'template' ? (asset.data as Partial<MessageTemplate> | null)?.category ?? null : null,
  preview: bodyOf(asset).slice(0, PREVIEW_CHARS),
})

// ------------------------------------------------------------ the allowed list

type ListedRow = StoredAsset & { id: string; when_to_use: string; position: number }
type FileRow = FileData & { ref_id: string; title: string }

const FILE_COLUMNS = Prisma.sql`m.id::text AS ref_id, COALESCE(m.original_name, regexp_replace(m.object_key, '^.*/', '')) AS title,
  m.content_type, m.bucket, m.object_key, m.deleted_at IS NOT NULL AS deleted, m.in_library`

/** The kind always comes from the stored type, never from the caller. */
const toFileAsset = ({ ref_id, title, content_type, bucket, object_key, deleted, in_library }: FileRow): StoredAsset => ({
  kind: mediaKindOf(content_type) === 'image' ? 'media' : 'document', ref_id, title: cleanFilename(title),
  data: { content_type, bucket, object_key, deleted, in_library } satisfies FileData,
})

/**
 * The list in its order. The agent's files are read only while the AI may send them. The editor gets every row (files saved
 * while messages were edited with the media switch off can make more than the cap, and the admin must see them to remove some);
 * a live reply (`live`) keeps every message and then files up to the cap, so turning the switch on never drops a message.
 */
async function selectAssets(tx: TenantTransaction, accountId: string, agentId: string, live = false): Promise<ListedRow[]> {
  const messages = await selectMessages(tx, accountId, agentId)
  if (!aiMediaRepliesEnabled()) return messages
  const files = await tx.$queryRaw<(FileRow & Pick<ListedRow, 'id' | 'when_to_use' | 'position'>)[]>`
    SELECT f.id::text AS id, f.when_to_use, f.position, ${FILE_COLUMNS}
    FROM ai_agent_files f JOIN media_objects m ON m.account_id = f.account_id AND m.id = f.media_id
    WHERE f.account_id = ${accountId}::uuid AND f.agent_id = ${agentId}::uuid
    ORDER BY f.position, f.id LIMIT ${MAX_AGENT_ASSETS}`
  const kept = live ? files.slice(0, Math.max(0, MAX_AGENT_ASSETS - messages.length)) : files
  return [...messages, ...kept.map((f) => ({ ...toFileAsset(f), id: f.id, when_to_use: f.when_to_use, position: f.position }))]
    .sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1))
}

function selectMessages(tx: TenantTransaction, accountId: string, agentId: string): Promise<ListedRow[]> {
  return tx.$queryRaw<ListedRow[]>`
    SELECT a.id::text AS id, a.kind, COALESCE(a.quick_reply_id, a.template_id)::text AS ref_id, a.when_to_use, a.position,
      COALESCE(q.title, t.name) AS title,
      CASE WHEN a.kind = 'template' THEN to_jsonb(t) ELSE jsonb_build_object('kind', q.kind, 'interactive_payload', q.interactive_payload) END AS data
    FROM ai_agent_assets a
    LEFT JOIN quick_replies q ON q.account_id = a.account_id AND q.id = a.quick_reply_id
    LEFT JOIN message_templates t ON t.account_id = a.account_id AND t.id = a.template_id
    WHERE a.account_id = ${accountId}::uuid AND a.agent_id = ${agentId}::uuid
    ORDER BY a.position, a.id LIMIT ${MAX_AGENT_ASSETS}`
}

async function readList(tx: TenantTransaction, ctx: TenantContext, agentId: string): Promise<AgentAssetList> {
  const rows = await selectAssets(tx, ctx.accountId, agentId)
  const list: AgentAssetList = {
    assets: rows.map((r) => ({ ...toOption(r), id: r.id, when_to_use: r.when_to_use, problem: assetProblem(r) })),
    max: MAX_AGENT_ASSETS,
    ...(aiMediaRepliesEnabled() ? { files_available: true as const } : {}),
  }
  if (!ctx.role || !hasMinRole(ctx.role, 'admin')) return list
  const saved = await tx.$queryRaw<StoredAsset[]>`
    SELECT 'saved_message' AS kind, id::text AS ref_id, title, jsonb_build_object('kind', kind, 'interactive_payload', interactive_payload) AS data
    FROM quick_replies WHERE account_id = ${ctx.accountId}::uuid AND owner_user_id IS NULL AND kind = 'interactive' ORDER BY title, id LIMIT ${MAX_AVAILABLE_SAVED}`
  const templates = await tx.$queryRaw<StoredAsset[]>`
    SELECT 'template' AS kind, t.id::text AS ref_id, t.name AS title, to_jsonb(t) AS data
    FROM message_templates t WHERE t.account_id = ${ctx.accountId}::uuid AND t.status = 'APPROVED' ORDER BY t.name, t.id LIMIT ${MAX_AVAILABLE_TEMPLATES}`
  return { ...list, available: [...saved, ...templates].filter((a) => !assetProblem(a)).map(toOption) }
}

/** An agent's allowed list (any member); admins also get what they can add. Throws not_found. */
export async function listAgentAssets(ctx: TenantContext, agentId: string): Promise<AgentAssetList> {
  if (!ctx.role) throw new AgentError('forbidden')
  if (!isAgentId(agentId)) throw new AgentError('not_found')
  return withTenant(ctx, async (tx) => {
    const found = await tx.$queryRaw<unknown[]>`SELECT 1 FROM ai_agents WHERE account_id = ${ctx.accountId}::uuid AND id = ${agentId}::uuid`
    if (!found.length) throw new AgentError('not_found')
    return readList(tx, ctx, agentId)
  })
}

const assetsInputSchema = z.object({
  assets: z.array(z.object({
    kind: z.enum(['saved_message', 'template', 'media', 'document']),
    ref_id: z.string().refine(isAgentId).transform((v) => v.toLowerCase()),
    when_to_use: z.string().transform((v) => v.normalize('NFC').replace(/\s+/g, ' ').trim()).pipe(z.string().max(ASSET_WHEN_MAX)),
  }).strict()).max(MAX_AGENT_ASSETS).refine((list) => new Set(list.map((a) => `${a.kind}:${a.ref_id}`)).size === list.length),
}).strict()

export type AgentAssetsInput = z.infer<typeof assetsInputSchema>

/** The PUT body; throws invalid_input, also for a file while the AI may not send files. */
export function parseAssetsInput(body: unknown): AgentAssetsInput {
  const parsed = assetsInputSchema.safeParse(body)
  if (!parsed.success || (!aiMediaRepliesEnabled() && parsed.data.assets.some((a) => isFileKind(a.kind)))) throw new AgentError('invalid_input')
  return parsed.data
}

/**
 * Replaces the whole list (admin), all or nothing. A message already on the list may stay when it has a problem now; a
 * new one must have none. While the AI may not send files, the agent's stored files stay as they are.
 */
export async function replaceAgentAssets(ctx: TenantContext, agentId: string, input: AgentAssetsInput): Promise<AgentAssetList> {
  if (!ctx.role || !hasMinRole(ctx.role, 'admin')) throw new AgentError('forbidden')
  if (!isAgentId(agentId)) throw new AgentError('not_found')
  const { accountId } = ctx
  return withTenant(ctx, async (tx) => {
    // The lock serialises two admins saving the same list.
    const locked = await tx.$queryRaw<unknown[]>`SELECT 1 FROM ai_agents WHERE account_id = ${accountId}::uuid AND id = ${agentId}::uuid FOR UPDATE`
    if (!locked.length) throw new AgentError('not_found')
    await requireFeature(tx, accountId, 'ai_assistant')
    const withFiles = aiMediaRepliesEnabled()
    const refs = (kind: AssetKind) => input.assets.filter((a) => a.kind === kind).map((a) => a.ref_id)
    const fileRefs = withFiles ? [...refs('media'), ...refs('document')] : []
    // Locked against a delete from the media library, which takes the same row before it looks for what still uses the file.
    const files = fileRefs.length ? (await tx.$queryRaw<FileRow[]>`
      SELECT ${FILE_COLUMNS} FROM media_objects m
      WHERE m.account_id = ${accountId}::uuid AND m.id = ANY(${fileRefs}::uuid[]) ORDER BY m.id FOR SHARE`).map(toFileAsset) : []
    // Only shared saved messages: the admin's own private one answers not_found, like anyone else's.
    const stored = await tx.$queryRaw<StoredAsset[]>`
      SELECT 'saved_message' AS kind, id::text AS ref_id, title, jsonb_build_object('kind', kind, 'interactive_payload', interactive_payload) AS data
      FROM quick_replies WHERE account_id = ${accountId}::uuid AND owner_user_id IS NULL AND id = ANY(${refs('saved_message')}::uuid[])
      UNION ALL
      SELECT 'template', t.id::text, t.name, to_jsonb(t) FROM message_templates t
      WHERE t.account_id = ${accountId}::uuid AND t.id = ANY(${refs('template')}::uuid[])`
    const key = (a: { kind: string; ref_id: string }) => `${a.kind}:${a.ref_id}`
    const found = new Map([...stored, ...files].map((a) => [key(a), a]))
    const fileIds = new Set(files.map((f) => f.ref_id))
    // A new file comes from the media library; one that is only hidden there later stays on the list.
    const outsideLibrary = (a: StoredAsset) => isFileKind(a.kind) && !((a.data as FileData).in_library && (a.data as FileData).bucket === MEDIA_LIBRARY_BUCKET)
    const listed = new Set((await selectAssets(tx, accountId, agentId)).map(key))
    for (const asset of input.assets) {
      const row = found.get(key(asset))
      // The file exists but is of the other kind.
      if (!row && fileIds.has(asset.ref_id) && isFileKind(asset.kind)) throw new AgentError('asset_unavailable')
      if (!row) throw new AgentError('not_found')
      if (!listed.has(key(asset)) && (assetProblem(row) || outsideLibrary(row))) throw new AgentError('asset_unavailable')
    }
    await tx.$executeRaw`DELETE FROM ai_agent_assets WHERE account_id = ${accountId}::uuid AND agent_id = ${agentId}::uuid`
    if (withFiles) await tx.$executeRaw`DELETE FROM ai_agent_files WHERE account_id = ${accountId}::uuid AND agent_id = ${agentId}::uuid`
    for (const [position, asset] of input.assets.entries()) {
      if (isFileKind(asset.kind)) {
        await tx.$executeRaw`INSERT INTO ai_agent_files(account_id, agent_id, media_id, when_to_use, position, created_by)
          VALUES (${accountId}::uuid, ${agentId}::uuid, ${asset.ref_id}::uuid, ${asset.when_to_use}, ${position}, ${ctx.userId ?? null}::uuid)`
        continue
      }
      await tx.$executeRaw`INSERT INTO ai_agent_assets(account_id, agent_id, kind, quick_reply_id, template_id, when_to_use, position, created_by)
        VALUES (${accountId}::uuid, ${agentId}::uuid, ${asset.kind}, ${asset.kind === 'saved_message' ? asset.ref_id : null}::uuid,
          ${asset.kind === 'template' ? asset.ref_id : null}::uuid, ${asset.when_to_use}, ${position}, ${ctx.userId ?? null}::uuid)`
    }
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES (${accountId}::uuid, ${ctx.userId ?? null}::uuid, 'ai.agent_assets_updated', ${agentId},
        ${JSON.stringify({ saved_messages: refs('saved_message').length, templates: refs('template').length, ...(withFiles ? { files: fileRefs.length } : {}) })}::jsonb)`
    return readList(tx, ctx, agentId)
  })
}

// ------------------------------------------------------------ one reply

export interface RichAsset extends StoredAsset {
  /** The short id the model uses, A1 to A10. */
  id: string
  when_to_use: string
}

/** v1.5-i: a website chat shows at most this many chips (the model's buttons or list titles), each at most this long. */
export const WEBCHAT_CHIPS_MAX = 4
export const WEBCHAT_CHIP_TITLE_MAX = 40

export interface RichContext {
  channel: 'whatsapp' | 'instagram' | 'webchat'
  agentId: string
  assets: RichAsset[]
  /** Set only when this reply may send files. */
  media?: true
  /** The product photos this reply may send; the caller adds them (it knows the customer). */
  photos?: ProductPhoto[]
  /** Set only when this reply may sell (v1.5-f): the caller then reads the shop items. */
  selling?: true
  /** The shop items this reply may show as cards or put in a cart; the caller adds them. */
  items?: SellItem[]
  /**
   * Set only when this reply may take the order with a payment link (v1.5-g): the switch is on, the agent sells and has a
   * limit, and the channel is WhatsApp. `maxMinor`: the agent's limit in the store currency; `followupText`: its one follow-up.
   * `goods` (left-d): the workspace lets the AI take orders for goods that ship, after a confirm tap (goods-order.ts).
   */
  orderTaking?: { maxMinor: number; followupText: string | null; agentId: string; goods?: boolean }
}

/**
 * The gate every template path asks first: whether this contact (opted out or blocked) must not get a template. The
 * template sender leaves it to its caller. A failed read counts as a refusal.
 */
export async function contactRefusesTemplates(accountId: string, contactId: string): Promise<boolean> {
  try {
    const { templateConsentRefusal } = await import('@/lib/actions/send')
    return (await templateConsentRefusal(databaseAdmin({ accountId, role: 'owner' }), accountId, contactId)) !== null
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'template_consent_failed', accountId, error })
    return true
  }
}

/**
 * What this reply may use, or null for plain text only (the deployment or the agent has it off, or the read failed: that
 * never costs the reply). The worker passes its own client; without one the caller's role reads. A live reply names its
 * contact: one who opted out is not offered templates.
 */
export async function loadRichContext(ctx: TenantContext,
  agent: { id: string; rich_replies?: boolean; selling?: boolean; order_max_minor?: number | null; sales_followup_text?: string | null } | null,
  channel: 'whatsapp' | 'instagram' | 'webchat' | 'messenger', db?: PrismaClient, contactId?: string): Promise<RichContext | null> {
  // v2.3-g: Messenger: plain text only.
  if (agent?.rich_replies !== true || !aiRichRepliesEnabled() || channel === 'messenger') return null
  // Instagram and (v1.5-i) website chat: buttons only; no templates, files, photos, selling or order taking.
  if (channel === 'instagram' || channel === 'webchat') return { channel, agentId: agent.id, assets: [] }
  try {
    const maxMinor = agent.selling === true && aiOrderTakingEnabled() && typeof agent.order_max_minor === 'number' && agent.order_max_minor > 0
      ? agent.order_max_minor : null
    const { rows, goods } = await withTenant(ctx, async (tx) => ({
      rows: await selectAssets(tx, ctx.accountId, agent.id, true),
      goods: maxMinor !== null && (await tx.$queryRaw<{ goods_orders_enabled: boolean }[]>`
        SELECT goods_orders_enabled FROM ai_workspace_settings WHERE account_id=${ctx.accountId}::uuid`)[0]?.goods_orders_enabled === true,
    }), db)
    let usable = rows.filter((r) => !assetProblem(r))
    if (contactId && usable.some((r) => r.kind === 'template') && await contactRefusesTemplates(ctx.accountId, contactId)) {
      usable = usable.filter((r) => r.kind !== 'template')
    }
    return {
      channel, agentId: agent.id, assets: usable.map((r, i) => ({ ...r, id: `A${i + 1}` })),
      ...(aiMediaRepliesEnabled() ? { media: true as const } : {}),
      ...(agent.selling === true && aiSellingEnabled() ? { selling: true as const } : {}),
      ...(maxMinor !== null ? { orderTaking: { maxMinor, followupText: agent.sales_followup_text ?? null, agentId: agent.id, goods } } : {}),
    }
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'rich_context_failed', accountId: ctx.accountId, error })
    return null
  }
}

const promptLine = (text: string) => defuseUntrustedText(text).replace(/\s+/g, ' ').trim()

/** The prompt section for this reply (buildAgentSystemPrompt `richReplies`). */
export function richPromptSection(context: RichContext): string {
  return richReplyRule({
    // v1.5-i: a website chat gets the Instagram wording (buttons only).
    channel: context.channel === 'webchat' ? 'instagram' : context.channel,
    assets: context.assets.map((a) => ({
      id: a.id, kind: a.kind, name: promptLine(nameOf(a)).replace(/"/g, "'"), whenToUse: promptLine(a.when_to_use),
      says: promptLine(plainBodyOf(a)).slice(0, SAYS_CHARS),
    })),
    photos: context.photos?.map((p) => ({ id: p.id, name: promptLine(p.name).replace(/"/g, "'") })),
    items: context.selling ? context.items?.map((i) => ({ id: i.id, name: promptLine(i.name).replace(/"/g, "'"), card: !!i.retailerId })) : undefined,
    ...(context.selling && context.orderTaking ? { orderTaking: true } : {}),
  })
}

const assetFor = (action: ReplyAction | null, context: RichContext | null): RichAsset | null =>
  action?.type === 'asset' ? context?.assets.find((a) => a.id === action.id) ?? null : null

const photoFor = (action: ReplyAction | null, context: RichContext | null): ProductPhoto | null =>
  action?.type === 'photo' ? context?.photos?.find((p) => p.id === action.id) ?? null : null

/**
 * The chosen message's own words, or the name of the chosen file or product: what is guarded, and what goes as text if the
 * message cannot, when the model wrote only the block.
 */
export function assetText(action: ReplyAction | null, context: RichContext | null): string {
  if (isCommerceAction(action)) return chosenItems(action, context)?.map((i) => i.name).join(', ') ?? ''
  const asset = assetFor(action, context)
  if (!asset) return photoFor(action, context)?.name ?? ''
  return isFileKind(asset.kind) ? nameOf(asset).replace(/\.[a-z0-9]{1,5}$/i, '') : plainBodyOf(asset)
}

/** Whether the model chose a file or a product photo: block-only, its text is only that file's or product's name. */
export const choseFile = (action: ReplyAction | null, context: RichContext | null): boolean => {
  if (isCommerceAction(action)) return true
  if (photoFor(action, context)) return true
  const asset = assetFor(action, context)
  return !!asset && isFileKind(asset.kind)
}

/** Whether the model chose an approved template. */
export const choseTemplate = (action: ReplyAction | null, context: RichContext | null): boolean => assetFor(action, context)?.kind === 'template'

export type RichPlan = {
  /** The message's text and tappable options, as the customer sees them. */
  text: string
  options: string[]
  /** The message of the allowed list this is, if any. */
  asset: { kind: AssetKind; name: string } | null
  /** What the AI activity log stores. */
  visible: string
} & (
  /** left-d: `goodsOrder` is set on the order summary with the confirm button; its session is opened just before the send. */
  | { kind: 'interactive'; payload: InteractiveMessagePayload; goodsOrder?: AiGoodsOrder }
  | { kind: 'template'; name: string; language: string }
  | { kind: 'instagram'; titles: string[] }
  /** v1.5-i: website chat chips (the visitor's tap is an ordinary visitor message). */
  | { kind: 'webchat'; titles: string[] }
  /** One picture or document with the answer as its caption. `link` stays on the server. */
  | { kind: 'file'; mediaKind: 'image' | 'document'; link: string; filename?: string }
  /** v1.5-f: product cards; `fallbackText` (the text with the product links) goes once if they certainly cannot. */
  | { kind: 'products'; message: CommerceMessage; fallbackText: string }
  /** v1.5-f: `text` with server-made links (product pages or the cart), sent as text. `cart` is made only at send time. */
  | { kind: 'link'; fallbackText: string; cart?: AiCart; /** v1.5-g: the AI order whose payment link `text` carries. */ aiOrderId?: string }
  /**
   * v1.5-g: the payment link of the order this reply took has an unclear outcome: nothing is sent, a person takes the chat
   * (auto-reply.ts). Never reaches the sender.
   */
  | { kind: 'handoff'; reason: 'payment_unclear' }
)

/** v1.5-f: a planned AI cart link. Nothing exists in the database until reply-send.ts opens it (openAiCart). */
export interface AiCart {
  sessionId: string
  /** The link `text` carries; derived from the seeded session id, so the plan makes nothing. */
  url: string
  contactId: string
  conversationId: string
  whatsappConfigId: string | null
  lines: { variantId: string; qty: number }[]
  /** Meta's id of the customer message: the reply's intent key, read by the 'ai.cart_activate' safety net. */
  inboundMessageId: string
}

/**
 * left-d: the order the customer is asked to confirm. Kept as a storefront session with this cart and address (no order,
 * no stock held) that goods-order.ts opens just before the summary goes out; only the button tap places it.
 */
export interface AiGoodsOrder {
  sessionId: string
  contactId: string
  conversationId: string
  whatsappConfigId: string | null
  lines: { variantId: string; qty: number }[]
  address: StorefrontAddress
  /** The total the summary shows, shipping included (checkout's own quote). */
  totalMinor: number
  inboundMessageId: string
  /** The reply's text with the product links: what goes when the summary certainly cannot. */
  fallbackText: string
}

const shown = (text: string, options: string[]) => ({ text, options, visible: options.length ? `${text}\n\nOptions: ${options.join(', ')}` : text })

/** The labels the model wrote, all of them, for the output guards. */
const modelLabels = (action: ReplyAction): string[] => action.type === 'buttons' ? action.options
  : action.type === 'list' ? [action.button, ...action.options.flatMap((o) => (o.description ? [o.title, o.description] : [o.title]))]
  : action.type === 'products' ? [action.title] : []

/** The file with the text as its caption, or null when the text is too long for one: then the text goes alone. */
function filePlan(text: string, file: { kind: 'media' | 'document'; name: string; link: string }): RichPlan | null {
  if (!text.trim() || text.length > CAPTION_MAX) return null
  const picture = file.kind === 'media'
  return {
    kind: 'file', mediaKind: picture ? 'image' : 'document', link: file.link, ...(picture ? {} : { filename: file.name }),
    asset: { kind: file.kind, name: file.name }, text, options: [], visible: `${text}\n[${picture ? 'Photo' : 'File'}: ${file.name}]`,
  }
}

/**
 * The exact message for the model's action, or null: the plain text goes instead. `text` already passed the output
 * guards; every label must pass the same ones unchanged. `asset` is the chosen message and `photo` the chosen product photo as
 * they are stored now; `fill` is the customer's details for a saved message that uses them (left-c).
 */
export function planRichReply(args: {
  action: ReplyAction
  channel: 'whatsapp' | 'instagram' | 'webchat'
  text: string
  asset: StoredAsset | null
  photo?: ProductPhoto | null
  fill?: QuickReplyVariableContext | null
  guard: { allow: UrlAllowlist; healthWorkspace: boolean }
}): RichPlan | null {
  const { action, channel, text, asset, photo, fill, guard } = args
  // Planned with the database in planCommerceReply.
  if (isCommerceAction(action)) return null
  if (action.type === 'photo') {
    if (channel !== 'whatsapp' || !photo || !aiMediaRepliesEnabled()) return null
    return filePlan(text, { kind: 'media', name: photo.name, link: photo.link })
  }
  if (action.type === 'asset') {
    if (channel !== 'whatsapp' || !asset || assetProblem(asset)) return null
    if (isFileKind(asset.kind)) {
      if (!aiMediaRepliesEnabled()) return null
      const file = asset.data as FileData
      return filePlan(text, { kind: asset.kind, name: nameOf(asset), link: mediaObjectUrl(file.bucket, file.object_key) })
    }
    const named = { kind: asset.kind, name: nameOf(asset) }
    if (asset.kind === 'template') {
      const template = asset.data as MessageTemplate
      return { kind: 'template', name: template.name, language: template.language!, asset: named,
        ...shown(template.body_text, (template.buttons ?? []).map((b) => b.text)) }
    }
    const payload = filledPayload(savedPayload(asset)!, fill)
    if (!payload) return null
    return { kind: 'interactive', payload, asset: named, ...shown(payload.body, optionTitles(payload)) }
  }
  const labels = modelLabels(action)
  // Each label alone, and all of them as they are read together.
  for (const label of [...labels, labels.join(' ')]) {
    const guarded = guardCustomerText(label, guard)
    if (!guarded.ok || guarded.text !== label || guarded.flags.length) return null
  }
  const titles = action.type === 'buttons' ? action.options : action.options.map((o) => o.title)
  if (channel === 'instagram') {
    if (titles.length > AGENT_QUICK_REPLIES_MAX || titles.some((t) => [...t].length > AGENT_QUICK_REPLY_TITLE_MAX)) return null
    return { kind: 'instagram', titles, asset: null, ...shown(text, titles) }
  }
  if (channel === 'webchat') {
    if (titles.length > WEBCHAT_CHIPS_MAX || titles.some((t) => [...t].length > WEBCHAT_CHIP_TITLE_MAX)) return null
    return { kind: 'webchat', titles, asset: null, ...shown(text, titles) }
  }
  if (text.length > INTERACTIVE_LIMITS.bodyMaxLength) return null
  // The ids are made here. A tap on one comes back to the AI as typed text (ai-tap.ts).
  const payload: InteractiveMessagePayload = action.type === 'buttons'
    ? { kind: 'buttons', body: text, buttons: action.options.map((title, i) => ({ id: `ai:b${i + 1}`, title })) }
    : { kind: 'list', body: text, button_label: action.button, sections: [{ rows: action.options.map((o, i) => ({ id: `ai:r${i + 1}`, ...o })) }] }
  return validateInteractivePayload(payload).ok ? { kind: 'interactive', payload, asset: null, ...shown(text, titles) } : null
}

/** The details of the reply's own contact, read by workspace and id. */
async function customerDetails(tx: TenantTransaction, accountId: string, contactId: string): Promise<QuickReplyVariableContext | null> {
  const [row] = await tx.$queryRaw<{ name: string | null; phone: string | null; email: string | null; company: string | null; city: string | null; business: string }[]>`
    SELECT c.name, c.phone, c.email, c.company, c.city, a.name AS business FROM contacts c JOIN accounts a ON a.id=c.account_id
    WHERE c.account_id=${accountId}::uuid AND c.id=${contactId}::uuid`
  return row ? { contact: row, businessName: row.business } : null
}

/**
 * planRichReply with the chosen message, file or photo read again: one taken off the list, edited into a problem, deleted or paused since the
 * prompt was built is not sent. Never throws; null means the plain text goes.
 */
export async function planReply(ctx: TenantContext, args: {
  action: ReplyAction
  context: RichContext
  text: string
  allow: UrlAllowlist
  /** Asked only when a label is in a script the guards cannot read. */
  healthWorkspace: () => Promise<boolean>
  /** The live reply: products and cart links (v1.5-f) and a saved message with customer details (left-c) need it, and are never planned without it. */
  reply?: { conversationId: string; contactId: string; inboundMessageId: string | null | undefined }
}, db?: PrismaClient): Promise<RichPlan | null> {
  const { action, context, text, allow } = args
  try {
    if (isCommerceAction(action)) {
      const healthWorkspace = hasUncoveredScript(`${text} ${modelLabels(action).join(' ')}`) ? await args.healthWorkspace() : false
      const plan = args.reply && context.selling ? await planCommerceReply(ctx, { action, context, text, allow, healthWorkspace, reply: args.reply }, db) : null
      if (!plan) logAiEvent({ feature: 'auto_reply', reason: 'rich_action_dropped', accountId: ctx.accountId })
      return plan
    }
    const chosen = assetFor(action, context)
    const contactId = args.reply?.contactId
    const { asset, fill } = chosen ? await withTenant(ctx, async (tx) => {
      const asset = (await selectAssets(tx, ctx.accountId, context.agentId, true)).find((a) => a.kind === chosen.kind && a.ref_id === chosen.ref_id) ?? null
      const payload = asset?.kind === 'saved_message' ? savedPayload(asset) : null
      return { asset, fill: payload && contactId && hasPlaceholder(textParts(payload)) ? await customerDetails(tx, ctx.accountId, contactId) : null }
    }, db) : { asset: null, fill: null }
    const offered = photoFor(action, context)
    const photo = offered && await productPhotoLive(ctx, offered, db) ? offered : null
    const healthWorkspace = hasUncoveredScript(modelLabels(action).join(' ')) ? await args.healthWorkspace() : false
    const plan = planRichReply({ action, channel: context.channel, text, asset, photo, fill, guard: { allow, healthWorkspace } })
    if (!plan) logAiEvent({ feature: 'auto_reply', reason: 'rich_action_dropped', accountId: ctx.accountId })
    return plan
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'rich_plan_failed', accountId: ctx.accountId, error })
    return null
  }
}
