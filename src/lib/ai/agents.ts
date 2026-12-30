// ============================================================
// AI agents (ai_agents): several named agents per workspace, each with a
// role, its own instructions, tone and handoff rules, the channels it
// answers on and its working hours.
//
// Exactly one agent answers a customer message (pickAgentTx). A website chat
// whose page matches one of the widget's page rules (v1.5-j) gets that rule's
// agent first, while it is enabled, answers website chats and is within its
// hours. Otherwise the agent that already replied in the conversation if it
// is still eligible, else the first enabled agent (by position, then age)
// whose channel and hours match.
// None eligible: nobody answers and the message waits for a person.
//
// The default agent (is_default) is the workspace's original single agent:
// its instructions, tone and handoff rules live in ai_agent_profiles (the
// setup wizard edits them), so a workspace keeps answering exactly as before.
// A workspace with no ai_agents rows at all still runs the legacy single
// agent (every channel, every hour); an admin opening the list creates the
// default row, enabled on both channels at every hour, which is the same.
//
// RLS: every member reads; admins write (checked here first); the worker reads.
// Every query runs inside withTenant with an explicit account_id.
// ============================================================

import { z } from 'zod'
import { hasMinRole } from '@/lib/auth/roles'
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { workspaceTimezone } from '@/lib/analytics/range'
import { dataError } from '@/lib/data/errors'
import { requireItemRoom } from '@/lib/billing/limits'
import { requireFeature } from '@/lib/billing/entitlements'
import { aiFallbackMessageEnabled } from './fallback-flag'
import { voiceRepliesEnabled } from './voice-flag'
import { aiOrderTakingEnabled, aiRichRepliesEnabled, aiSellingEnabled } from './rich-replies-flag'
import { withoutFallbackKeys } from './handoff-options'
import { messengerAutomationEnabled } from '@/lib/messenger/config'
import { webchatAiEnabled } from '@/lib/webchat/config'
import { pageAgentIdTx } from '@/lib/webchat/agent-rules-store'
import {
  AGENT_TONES, DEFAULT_HANDOFF_RULES, assertHandoffPersonTx, assertHandoffRulesFit, handoffRulesSchema, loadAgentProfileTx, parseHandoffRules, saveAgentProfileTx,
  type AgentProfile, type AgentTone, type HandoffRules,
} from './agent-profile'

export const AGENT_ROLES = ['sales', 'support', 'bookings', 'orders', 'general'] as const
export type AgentRole = (typeof AGENT_ROLES)[number]
export const AGENT_CHANNELS = ['whatsapp', 'instagram', 'webchat', 'messenger'] as const
export type AgentChannel = (typeof AGENT_CHANNELS)[number]

/** The channels an agent may be given now: website chat only while WEBCHAT_AI_ENABLED is on (v1.5-i), Messenger only while MESSENGER_AUTOMATION_ENABLED is (v2.3-g). */
export function availableAgentChannels(): AgentChannel[] {
  return AGENT_CHANNELS.filter((c) => c === 'webchat' ? webchatAiEnabled() : c === 'messenger' ? messengerAutomationEnabled() : true)
}
export const HOURS_MODES = ['always', 'during', 'outside'] as const
export type HoursMode = (typeof HOURS_MODES)[number]

export const MAX_AGENTS = 20
export const AGENT_NAME_MAX = 60
export const AGENT_INSTRUCTIONS_MAX = 4000
/** v1.5-g: the largest payment link limit an agent may have (ai_agents_order_max_minor_check). */
export const AGENT_ORDER_MAX_MINOR = 1_000_000_000_000
/** v1.5-g: the longest follow-up text (ai_agents_sales_followup_text_check). */
export const AGENT_FOLLOWUP_MAX = 300
/** Operator-written Instagram quick replies under an agent's answers (the database CHECK holds the count). */
export const AGENT_QUICK_REPLIES_MAX = 3
/** Meta's quick-reply title limit (graph-limits quickReplyTitleChars), in code points. */
export const AGENT_QUICK_REPLY_TITLE_MAX = 20
/** Window of the per-agent numbers on the agent cards. */
export const AGENT_STATS_DAYS = 30
/** The default agent's name when it is first created. */
export const DEFAULT_AGENT_NAME = 'Assistant'

export interface AgentHours {
  mode: HoursMode
  /** 'HH:MM' (24-hour) in the workspace's inbox time zone; null when mode is 'always'. */
  from: string | null
  to: string | null
}

export interface AiAgent {
  id: string
  name: string
  role: AgentRole
  instructions: string | null
  tone: AgentTone | null
  channels: AgentChannel[]
  hours: AgentHours
  handoff_rules: HandoffRules
  /** Up to 3 button titles sent under this agent's Instagram answers; [] for none. Never written by the model. */
  instagram_quick_replies: string[]
  /** The agent answers voice notes (v1.5-b). Present only while AI_VOICE_REPLIES_ENABLED is on. */
  answer_voice_notes?: boolean
  /** The agent may answer with buttons, lists and its allowed messages (v1.5-d). Present only while AI_RICH_REPLIES_ENABLED is on. */
  rich_replies?: boolean
  /** The agent may show products and send a filled cart link (v1.5-f). Present only while AI_SELLING_ENABLED is on. */
  selling?: boolean
  /**
   * The largest cart (store currency, minor units) the agent may turn into an order with a payment link; null = never
   * (v1.5-g). Present only while AI_ORDER_TAKING_ENABLED is on.
   */
  order_max_minor?: number | null
  /** The owner's one follow-up for an unpaid AI order link; null = none (v1.5-g). Present only while AI_ORDER_TAKING_ENABLED is on. */
  sales_followup_text?: string | null
  enabled: boolean
  is_default: boolean
  position: number
  created_at: string
  updated_at: string
  /**
   * True for the stand-in a member who is not an admin sees before any ai_agents row exists: the legacy
   * single agent that answers today. It has no row, so it cannot be edited, switched, tested by id or deleted.
   */
  synthetic?: boolean
}

/** The id of the read-only stand-in for the legacy agent (not a UUID, so no agent route accepts it). */
export const LEGACY_AGENT_ID = 'legacy'

/**
 * The legacy single agent as a read-only card: every channel, every hour, the workspace profile's
 * instructions, tone and handover rules (exactly what pickAgent falls back to with no rows).
 */
export function legacyAgent(profile: AgentProfile | null, now: Date = new Date()): AiAgent {
  const at = now.toISOString()
  return {
    id: LEGACY_AGENT_ID, name: DEFAULT_AGENT_NAME, role: 'general',
    instructions: profile?.instructions ?? null, tone: profile?.tone ?? null,
    handoff_rules: profile?.handoff_rules ?? { ...DEFAULT_HANDOFF_RULES },
    channels: availableAgentChannels(), hours: { mode: 'always', from: null, to: null }, instagram_quick_replies: [],
    ...(voiceRepliesEnabled() ? { answer_voice_notes: false } : {}),
    ...(aiRichRepliesEnabled() ? { rich_replies: false } : {}),
    ...(aiSellingEnabled() ? { selling: false } : {}),
    ...(aiOrderTakingEnabled() ? { order_max_minor: null, sales_followup_text: null } : {}),
    enabled: true, is_default: true, position: 0, created_at: at, updated_at: at, synthetic: true,
  }
}

export interface AgentStats {
  /** Conversations the agent replied in or handed off, last AGENT_STATS_DAYS days. */
  handled: number
  /** Of those, conversations it replied in and never handed to a person. */
  solved: number
}

export type AgentErrorCode = 'forbidden' | 'invalid_input' | 'not_found' | 'name_taken' | 'limit_reached' | 'default_agent'
  | 'not_configured' | 'account_disconnected' | 'asset_unavailable'
const STATUS: Record<AgentErrorCode, number> = {
  forbidden: 403, invalid_input: 400, not_found: 404, name_taken: 409, limit_reached: 409, default_agent: 409,
  not_configured: 409, account_disconnected: 409, asset_unavailable: 400,
}

export class AgentError extends Error {
  readonly status: number
  constructor(readonly code: AgentErrorCode) {
    super(`AI agent request refused: ${code}`)
    this.name = 'AgentError'
    this.status = STATUS[code]
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
export const isAgentId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)

const hoursSchema = z.object({
  mode: z.enum(HOURS_MODES),
  from: z.string().regex(TIME).nullable().optional(),
  to: z.string().regex(TIME).nullable().optional(),
}).strict().transform((h, ctx): AgentHours => {
  if (h.mode === 'always') return { mode: 'always', from: null, to: null }
  if (!h.from || !h.to || h.from >= h.to) {
    ctx.addIssue({ code: 'custom', message: 'The start time must be before the end time' })
    return z.NEVER
  }
  return { mode: h.mode, from: h.from, to: h.to }
})

const quickReplyTitle = z.string().transform((v) => v.normalize('NFC').replace(/\s+/g, ' ').trim())
  .pipe(z.string().min(1).refine((v) => [...v].length <= AGENT_QUICK_REPLY_TITLE_MAX))

/** Trimmed, non-empty, at most 20 characters each, at most 3, no two the same (ignoring case). */
export const quickRepliesSchema = z.array(quickReplyTitle).max(AGENT_QUICK_REPLIES_MAX)
  .refine((list) => new Set(list.map((t) => t.toLowerCase())).size === list.length)

export const agentInputSchema = z.object({
  name: z.string().transform((v) => v.normalize('NFC').replace(/\s+/g, ' ').trim())
    .pipe(z.string().min(1).max(AGENT_NAME_MAX)),
  role: z.enum(AGENT_ROLES),
  instructions: z.union([z.string(), z.null()]).transform((v) => (v ?? '').trim() || null)
    .pipe(z.string().max(AGENT_INSTRUCTIONS_MAX).nullable()),
  tone: z.enum(AGENT_TONES).nullable(),
  channels: z.array(z.enum(AGENT_CHANNELS)).min(1).max(AGENT_CHANNELS.length).transform((list) => AGENT_CHANNELS.filter((c) => list.includes(c))),
  // v1.5-i: an existing agent gains or loses website chat (update only; WEBCHAT_AI_ENABLED on).
  webchat: z.boolean(),
  hours: hoursSchema,
  handoff_rules: handoffRulesSchema,
  instagram_quick_replies: quickRepliesSchema,
  answer_voice_notes: z.boolean(),
  rich_replies: z.boolean(),
  selling: z.boolean(),
  // v1.5-g: positive minor units up to the column's check; null turns payment links off.
  order_max_minor: z.number().int().positive().max(AGENT_ORDER_MAX_MINOR).nullable(),
  // v1.5-g: the empty string clears it.
  sales_followup_text: z.union([z.string(), z.null()]).transform((v) => (v ?? '').trim() || null)
    .pipe(z.string().max(AGENT_FOLLOWUP_MAX).nullable()),
  enabled: z.boolean(),
}).partial().strict()

export type AgentInput = z.infer<typeof agentInputSchema>

/** A create or edit body; throws invalid_input. A new agent needs a name and instructions. The hand-over choices and
 * "Answer voice notes" and "Buttons and ready-made messages" are dropped while their switch is off; an edit of only that choice then changes nothing. */
export function parseAgentInput(body: unknown, creating: boolean): AgentInput {
  const parsed = agentInputSchema.safeParse(body)
  if (!parsed.success) throw new AgentError('invalid_input')
  if (creating && (!parsed.data.name || !parsed.data.instructions)) throw new AgentError('invalid_input')
  if (!creating && Object.keys(parsed.data).length === 0) throw new AgentError('invalid_input')
  const input = { ...parsed.data }
  // v1.5-i: website chat is given through `channels` on create and `webchat` on update, only while its switch is on.
  if (creating || !webchatAiEnabled()) delete input.webchat
  if (input.channels) {
    // v2.3-g: Messenger too: an existing agent gains it when it is chosen for a Page (agent-accounts.ts).
    const channels = input.channels.filter((c) => (c !== 'webchat' && c !== 'messenger') || (creating && availableAgentChannels().includes(c)))
    if (!channels.length) throw new AgentError('invalid_input')
    input.channels = channels
  }
  if (!voiceRepliesEnabled()) delete input.answer_voice_notes
  if (!aiRichRepliesEnabled()) delete input.rich_replies
  if (!aiSellingEnabled()) delete input.selling
  if (!aiOrderTakingEnabled()) {
    delete input.order_max_minor
    delete input.sales_followup_text
  }
  const rules = input.handoff_rules
  return rules && !aiFallbackMessageEnabled() ? { ...input, handoff_rules: withoutFallbackKeys(rules) } : input
}

// ------------------------------------------------------------ hours and selection (pure)

/** Minutes since local midnight of `at` in `timeZone` (UTC when the zone is unknown). */
export function localMinutes(at: Date, timeZone: string): number {
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at)
  } catch {
    parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at)
  }
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  return (get('hour') % 24) * 60 + get('minute')
}

const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))

/** Whether the agent's hours cover `minutes` (from inclusive, to exclusive). */
export function withinHours(hours: AgentHours, minutes: number): boolean {
  if (hours.mode === 'always' || !hours.from || !hours.to) return true
  const inside = minutes >= minutesOf(hours.from) && minutes < minutesOf(hours.to)
  return hours.mode === 'during' ? inside : !inside
}

export type AgentChoice = Pick<AiAgent, 'id' | 'enabled' | 'channels' | 'hours'>

/**
 * The one agent that answers. Eligible: on, has the channel, inside its hours,
 * and not switched off for the conversation's number or Instagram account
 * (`bindings`: agent id -> the stored choice for that account; no entry is the
 * default). An agent chosen explicitly for the account wins over agents that
 * cover it only by default. Within that group: the previous agent of the
 * conversation when it is in it, otherwise the first in list order.
 */
export function chooseAgent<T extends AgentChoice>(agents: readonly T[], channel: AgentChannel, minutes: number, previousAgentId: string | null,
  bindings: ReadonlyMap<string, boolean> = new Map()): T | null {
  const eligible = agents.filter((a) => a.enabled && a.channels.includes(channel) && withinHours(a.hours, minutes) && bindings.get(a.id) !== false)
  const explicit = eligible.filter((a) => bindings.get(a.id) === true)
  const group = explicit.length ? explicit : eligible
  const previous = previousAgentId ? group.find((a) => a.id === previousAgentId) : undefined
  return previous ?? group[0] ?? null
}

/**
 * The profile an agent replies with. The default agent uses the workspace
 * profile unchanged (null stays null: the legacy prompt). Any other agent
 * keeps the business details and replaces instructions, tone and rules.
 */
export function agentProfileFor(profile: AgentProfile | null, agent: Pick<AiAgent, 'is_default' | 'instructions' | 'tone' | 'handoff_rules'>): AgentProfile | null {
  if (agent.is_default) return profile
  const base: AgentProfile = profile ?? {
    business_name: null, business_type: null, website_url: null, instructions: null, greeting: null, tone: null,
    handoff_rules: { ...DEFAULT_HANDOFF_RULES }, setup_completed_at: null, updated_at: null,
  }
  return { ...base, instructions: agent.instructions, tone: agent.tone, handoff_rules: agent.handoff_rules }
}

// ------------------------------------------------------------ rows

const COLUMNS = `id::text, name, role, instructions, tone, channels, hours_mode, to_char(hours_from, 'HH24:MI') AS hours_from,
  to_char(hours_to, 'HH24:MI') AS hours_to, handoff_rules, instagram_quick_replies, answer_voice_notes, rich_replies, selling, order_max_minor, sales_followup_text, enabled, is_default, position, created_at, updated_at`

export interface AgentRow {
  id: string; name: string; role: string; instructions: string | null; tone: string | null; channels: string[]
  hours_mode: string; hours_from: string | null; hours_to: string | null; handoff_rules: unknown
  /** Absent on rows read before the column existed (tests, old fixtures): no quick replies. */
  instagram_quick_replies?: unknown
  answer_voice_notes?: boolean
  rich_replies?: boolean
  selling?: boolean
  order_max_minor?: bigint | number | null
  sales_followup_text?: string | null
  enabled: boolean; is_default: boolean; position: number; created_at: Date; updated_at: Date
}

export function toAgent(r: AgentRow, profile: AgentProfile | null): AiAgent {
  const mode = (HOURS_MODES as readonly string[]).includes(r.hours_mode) ? (r.hours_mode as HoursMode) : 'always'
  const own = {
    instructions: r.instructions,
    tone: (AGENT_TONES as readonly string[]).includes(r.tone ?? '') ? (r.tone as AgentTone) : null,
    handoff_rules: parseHandoffRules(r.handoff_rules),
  }
  // The default agent shows (and replies with) the workspace profile's fields.
  const fromProfile = r.is_default
    ? { instructions: profile?.instructions ?? null, tone: profile?.tone ?? null, handoff_rules: profile?.handoff_rules ?? { ...DEFAULT_HANDOFF_RULES } }
    : own
  return {
    id: r.id, name: r.name,
    role: (AGENT_ROLES as readonly string[]).includes(r.role) ? (r.role as AgentRole) : 'general',
    ...fromProfile,
    channels: AGENT_CHANNELS.filter((c) => (r.channels ?? []).includes(c)),
    hours: mode === 'always' ? { mode, from: null, to: null } : { mode, from: r.hours_from, to: r.hours_to },
    instagram_quick_replies: parseQuickReplies(r.instagram_quick_replies),
    ...(voiceRepliesEnabled() ? { answer_voice_notes: r.answer_voice_notes === true } : {}),
    ...(aiRichRepliesEnabled() ? { rich_replies: r.rich_replies === true } : {}),
    ...(aiSellingEnabled() ? { selling: r.selling === true } : {}),
    ...(aiOrderTakingEnabled() ? {
      order_max_minor: r.order_max_minor === null || r.order_max_minor === undefined ? null : Number(r.order_max_minor),
      sales_followup_text: r.sales_followup_text ?? null,
    } : {}),
    enabled: r.enabled, is_default: r.is_default, position: r.position,
    created_at: r.created_at.toISOString(), updated_at: r.updated_at.toISOString(),
  }
}

/** A stored list read defensively: anything that no longer passes the input rules reads as none. */
export function parseQuickReplies(value: unknown): string[] {
  const parsed = quickRepliesSchema.safeParse(value)
  return parsed.success ? parsed.data : []
}

export async function selectAgents(tx: TenantTransaction, accountId: string): Promise<AgentRow[]> {
  return tx.$queryRawUnsafe<AgentRow[]>(
    `SELECT ${COLUMNS} FROM ai_agents WHERE account_id=$1::uuid ORDER BY position, created_at, id LIMIT ${MAX_AGENTS + 5}`, accountId)
}

async function selectAgent(tx: TenantTransaction, accountId: string, id: string, lock = false): Promise<AgentRow | null> {
  const rows = await tx.$queryRawUnsafe<AgentRow[]>(
    `SELECT ${COLUMNS} FROM ai_agents WHERE account_id=$1::uuid AND id=$2::uuid${lock ? ' FOR UPDATE' : ''}`, accountId, id)
  return rows[0] ?? null
}

/** Creates the default agent when the workspace has no agents yet (admin transaction). */
export async function ensureDefaultAgent(tx: TenantTransaction, accountId: string, userId: string | null): Promise<void> {
  await tx.$executeRaw`INSERT INTO ai_agents(account_id, name, role, enabled, is_default, position, created_by)
    SELECT ${accountId}::uuid, ${DEFAULT_AGENT_NAME}, 'general', true, true, 0, ${userId}::uuid
    WHERE NOT EXISTS (SELECT 1 FROM ai_agents WHERE account_id=${accountId}::uuid)
    ON CONFLICT DO NOTHING`
}

/** Per-agent numbers from the AI activity log (admins only: the log holds customer text, so RLS hides it below admin). */
async function agentStats(tx: TenantTransaction, accountId: string, defaultId: string | null): Promise<Map<string, AgentStats>> {
  const rows = await tx.$queryRaw<{ agent_id: string | null; handled: number; solved: number }[]>`
    SELECT agent_id, count(*)::int AS handled, count(*) FILTER (WHERE replied AND NOT handed)::int AS solved FROM (
      SELECT agent_id::text AS agent_id, conversation_id, bool_or(outcome='replied') AS replied, bool_or(outcome='handed_off') AS handed
      FROM ai_reply_events
      WHERE account_id=${accountId}::uuid AND conversation_id IS NOT NULL AND outcome IN ('replied','handed_off')
        AND created_at >= now() - make_interval(days => ${AGENT_STATS_DAYS}::int)
      GROUP BY agent_id, conversation_id) c
    GROUP BY agent_id`
  const out = new Map<string, AgentStats>()
  for (const r of rows) {
    // Events from before agents existed were the single (now default) agent's.
    const id = r.agent_id ?? defaultId
    if (!id) continue
    const prev = out.get(id) ?? { handled: 0, solved: 0 }
    out.set(id, { handled: prev.handled + Number(r.handled), solved: prev.solved + Number(r.solved) })
  }
  return out
}

const isAdmin = (ctx: TenantContext) => !!ctx.role && hasMinRole(ctx.role, 'admin')
function assertAdmin(ctx: TenantContext): void {
  if (!isAdmin(ctx)) throw new AgentError('forbidden')
}

export interface AgentListView {
  agents: (AiAgent & { stats: AgentStats | null })[]
  /** The workspace saved its agent profile (setup wizard) at least once. */
  profile_saved: boolean
}

/**
 * Every agent in list order (any member); an admin's first visit creates the default agent. Before that,
 * other members see the legacy agent that answers today as a read-only stand-in (legacyAgent), not an
 * empty list.
 */
export async function listAgents(ctx: TenantContext): Promise<AgentListView> {
  if (!ctx.role) throw new AgentError('forbidden')
  return withTenant(ctx, async (tx) => {
    if (isAdmin(ctx)) await ensureDefaultAgent(tx, ctx.accountId, ctx.userId ?? null)
    const profile = await loadAgentProfileTx(tx, ctx.accountId)
    const rows = await selectAgents(tx, ctx.accountId)
    if (rows.length === 0) return { agents: [{ ...legacyAgent(profile), stats: null }], profile_saved: profile !== null }
    const defaultId = rows.find((r) => r.is_default)?.id ?? null
    const stats = isAdmin(ctx) ? await agentStats(tx, ctx.accountId, defaultId) : null
    return {
      agents: rows.map((r) => ({ ...toAgent(r, profile), stats: stats ? stats.get(r.id) ?? { handled: 0, solved: 0 } : null })),
      profile_saved: profile !== null,
    }
  })
}

/** One agent of this workspace (any member), or null. */
export async function getAgent(ctx: TenantContext, id: string): Promise<AiAgent | null> {
  if (!isAgentId(id)) return null
  return withTenant(ctx, async (tx) => {
    const row = await selectAgent(tx, ctx.accountId, id)
    return row ? toAgent(row, await loadAgentProfileTx(tx, ctx.accountId)) : null
  })
}

const audit = (tx: TenantTransaction, ctx: TenantContext, action: string, id: string, metadata: Record<string, unknown>) => tx.$executeRaw`
  INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
  VALUES (${ctx.accountId}::uuid, ${ctx.userId ?? null}::uuid, ${action}, ${id}, ${JSON.stringify(metadata)}::jsonb)`

async function assertNameFree(tx: TenantTransaction, accountId: string, name: string, exceptId: string | null): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM ai_agents
    WHERE account_id=${accountId}::uuid AND lower(name)=lower(${name}) AND (${exceptId}::uuid IS NULL OR id <> ${exceptId}::uuid)`
  if (rows.length) throw new AgentError('name_taken')
}

/** Maps a unique-name race to name_taken. */
function rethrow(error: unknown): never {
  if (!(error instanceof AgentError) && dataError(error).code === '23505') throw new AgentError('name_taken')
  throw error
}

/**
 * Adds an agent at the end of the list, switched off until an admin turns it on (admin). `storedHandoffUserId`: the
 * person the copied agent already hands chats to, who may have left the workspace since. `copyAssetsFrom`: the copied
 * agent, whose allowed messages (v1.5-d) the new one gets.
 */
export async function createAgent(ctx: TenantContext, input: AgentInput, opts: { storedHandoffUserId?: string | null; copyAssetsFrom?: string } = {}): Promise<AiAgent> {
  assertAdmin(ctx)
  if (!input.name) throw new AgentError('invalid_input')
  const name = input.name
  try {
    return await withTenant(ctx, async (tx) => {
      await requireFeature(tx, ctx.accountId, 'ai_assistant')
      await ensureDefaultAgent(tx, ctx.accountId, ctx.userId ?? null)
      const [{ n, next }] = await tx.$queryRaw<{ n: number; next: number }[]>`
        SELECT count(*)::int AS n, COALESCE(max(position) + 1, 0)::int AS next FROM ai_agents WHERE account_id=${ctx.accountId}::uuid`
      if (n >= MAX_AGENTS) throw new AgentError('limit_reached')
      // The plan's AI agents limit, on top of the flat MAX_AGENTS cap (the default agent counts).
      await requireItemRoom(tx, ctx.accountId, 'ai_agents')
      await assertNameFree(tx, ctx.accountId, name, null)
      const hours = input.hours ?? { mode: 'always', from: null, to: null }
      const rules = parseHandoffRules(input.handoff_rules ?? {})
      assertHandoffRulesFit(rules)
      await assertHandoffPersonTx(tx, ctx.accountId, rules, opts.storedHandoffUserId)
      const rows = await tx.$queryRawUnsafe<AgentRow[]>(
        `INSERT INTO ai_agents(account_id, name, role, instructions, tone, channels, hours_mode, hours_from, hours_to,
           handoff_rules, enabled, is_default, position, created_by, instagram_quick_replies, answer_voice_notes, rich_replies, selling,
           order_max_minor, sales_followup_text)
         VALUES ($1::uuid, $2, $3, $4, $5, $6::text[], $7, $8::time, $9::time, $10::jsonb, $11, false, $12, $13::uuid, $14::jsonb, $15, $16, $17,
           $18::bigint, $19)
         RETURNING ${COLUMNS}`,
        ctx.accountId, name, input.role ?? 'general', input.instructions, input.tone ?? null,
        input.channels ?? availableAgentChannels(), hours.mode, hours.from, hours.to, JSON.stringify(rules),
        input.enabled ?? false, Math.min(1000, next), ctx.userId ?? null, JSON.stringify(input.instagram_quick_replies ?? []), input.answer_voice_notes ?? false,
        input.rich_replies ?? false, input.selling ?? false,
        input.order_max_minor ?? null, input.sales_followup_text ?? null,
      )
      if (opts.copyAssetsFrom) {
        await tx.$executeRaw`INSERT INTO ai_agent_assets(account_id, agent_id, kind, quick_reply_id, template_id, when_to_use, position, created_by)
          SELECT account_id, ${rows[0].id}::uuid, kind, quick_reply_id, template_id, when_to_use, position, ${ctx.userId ?? null}::uuid
          FROM ai_agent_assets WHERE account_id=${ctx.accountId}::uuid AND agent_id=${opts.copyAssetsFrom}::uuid`
        // v1.5-e: the files too, also while the AI may not send them, so the copy is complete.
        await tx.$executeRaw`INSERT INTO ai_agent_files(account_id, agent_id, media_id, when_to_use, position, created_by)
          SELECT account_id, ${rows[0].id}::uuid, media_id, when_to_use, position, ${ctx.userId ?? null}::uuid
          FROM ai_agent_files WHERE account_id=${ctx.accountId}::uuid AND agent_id=${opts.copyAssetsFrom}::uuid`
      }
      await audit(tx, ctx, 'ai.agent_created', rows[0].id, { role: rows[0].role, channels: rows[0].channels, enabled: rows[0].enabled })
      return toAgent(rows[0], null)
    })
  } catch (error) {
    rethrow(error)
  }
}

/**
 * Edits an agent (admin). For the default agent, instructions, tone and
 * handoff rules are saved to the workspace profile in the same transaction.
 * `move` swaps the agent with its neighbour in the list (the answering order).
 */
export async function updateAgent(ctx: TenantContext, id: string, input: AgentInput & { move?: 'up' | 'down' }): Promise<AiAgent> {
  assertAdmin(ctx)
  if (!isAgentId(id)) throw new AgentError('not_found')
  try {
    return await withTenant(ctx, async (tx) => {
      const current = await selectAgent(tx, ctx.accountId, id, true)
      if (!current) throw new AgentError('not_found')
      // Only a choice whose switch is off was sent: nothing to change.
      if (!Object.keys(input).length) return toAgent(current, await loadAgentProfileTx(tx, ctx.accountId))
      await requireFeature(tx, ctx.accountId, 'ai_assistant')
      if (input.name !== undefined) await assertNameFree(tx, ctx.accountId, input.name, id)
      if (input.move) await moveAgent(tx, ctx.accountId, current, input.move)
      let profile = await loadAgentProfileTx(tx, ctx.accountId)
      const profileFields = current.is_default
        && (input.instructions !== undefined || input.tone !== undefined || input.handoff_rules !== undefined)
      if (profileFields) {
        profile = await saveAgentProfileTx(tx, ctx.accountId, {
          ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
          ...(input.tone !== undefined ? { tone: input.tone } : {}),
          ...(input.handoff_rules !== undefined ? { handoff_rules: input.handoff_rules } : {}),
        })
      }
      const own = !current.is_default
      const hours = input.hours
      // v1.5-i: `channels` sets WhatsApp and Instagram; website chat stays as it is unless `webchat` changes it, and Messenger
      // (v2.3-g) always stays. At least one remains.
      let channels: AgentChannel[] | null = null
      if (input.channels || input.webchat !== undefined) {
        const base = input.channels ?? current.channels
        const webchat = input.webchat ?? (current.channels ?? []).includes('webchat')
        channels = AGENT_CHANNELS.filter((c) => (c === 'webchat' ? webchat : (c === 'messenger' ? current.channels ?? [] : base).includes(c)))
        if (!channels.length) throw new AgentError('invalid_input')
      }
      const stored = parseHandoffRules(current.handoff_rules)
      const rules = own && input.handoff_rules !== undefined
        ? parseHandoffRules({ ...stored, ...stripUndefined(input.handoff_rules) })
        : null
      if (rules) {
        assertHandoffRulesFit(rules)
        await assertHandoffPersonTx(tx, ctx.accountId, rules, stored.handoff_user_id)
      }
      const rows = await tx.$queryRawUnsafe<AgentRow[]>(
        `UPDATE ai_agents SET
           name=COALESCE($3, name), role=COALESCE($4, role),
           instructions=CASE WHEN $5::boolean THEN $6 ELSE instructions END,
           tone=CASE WHEN $7::boolean THEN $8 ELSE tone END,
           channels=COALESCE($9::text[], channels),
           hours_mode=COALESCE($10, hours_mode),
           hours_from=CASE WHEN $10::text IS NULL THEN hours_from ELSE $11::time END,
           hours_to=CASE WHEN $10::text IS NULL THEN hours_to ELSE $12::time END,
           handoff_rules=COALESCE($13::jsonb, handoff_rules),
           enabled=COALESCE($14, enabled),
           instagram_quick_replies=COALESCE($15::jsonb, instagram_quick_replies),
           answer_voice_notes=COALESCE($16::boolean, answer_voice_notes),
           rich_replies=COALESCE($17::boolean, rich_replies),
           selling=COALESCE($18::boolean, selling),
           order_max_minor=CASE WHEN $19::boolean THEN $20::bigint ELSE order_max_minor END,
           sales_followup_text=CASE WHEN $21::boolean THEN $22 ELSE sales_followup_text END
         WHERE account_id=$1::uuid AND id=$2::uuid RETURNING ${COLUMNS}`,
        ctx.accountId, id, input.name ?? null, input.role ?? null,
        own && input.instructions !== undefined, input.instructions ?? null,
        own && input.tone !== undefined, input.tone ?? null,
        channels, hours?.mode ?? null, hours?.from ?? null, hours?.to ?? null,
        rules ? JSON.stringify(rules) : null, input.enabled ?? null,
        input.instagram_quick_replies ? JSON.stringify(input.instagram_quick_replies) : null,
        input.answer_voice_notes ?? null,
        input.rich_replies ?? null,
        input.selling ?? null,
        input.order_max_minor !== undefined, input.order_max_minor ?? null,
        input.sales_followup_text !== undefined, input.sales_followup_text ?? null,
      )
      const changed = Object.keys(input).filter((k) => k !== 'instructions' && k !== 'name')
      await audit(tx, ctx, 'ai.agent_updated', id, {
        fields: Object.keys(input), ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(changed.includes('channels') || changed.includes('webchat') ? { channels: rows[0].channels } : {}),
      })
      return toAgent(rows[0], profile)
    })
  } catch (error) {
    rethrow(error)
  }
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}

/** Swaps positions with the neighbour above or below (list order decides who answers first). */
async function moveAgent(tx: TenantTransaction, accountId: string, current: AgentRow, direction: 'up' | 'down'): Promise<void> {
  const rows = await selectAgents(tx, accountId)
  // Normalise positions first so equal positions still move.
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].position !== i) await tx.$executeRaw`UPDATE ai_agents SET position=${i} WHERE account_id=${accountId}::uuid AND id=${rows[i].id}::uuid`
  }
  const index = rows.findIndex((r) => r.id === current.id)
  const other = rows[direction === 'up' ? index - 1 : index + 1]
  if (index < 0 || !other) return
  const otherIndex = direction === 'up' ? index - 1 : index + 1
  await tx.$executeRaw`UPDATE ai_agents SET position=${otherIndex} WHERE account_id=${accountId}::uuid AND id=${current.id}::uuid`
  await tx.$executeRaw`UPDATE ai_agents SET position=${index} WHERE account_id=${accountId}::uuid AND id=${other.id}::uuid`
}

/** Deletes an agent (admin). The default agent cannot be deleted; its activity rows keep a null agent. */
export async function deleteAgent(ctx: TenantContext, id: string): Promise<void> {
  assertAdmin(ctx)
  if (!isAgentId(id)) throw new AgentError('not_found')
  await withTenant(ctx, async (tx) => {
    const current = await selectAgent(tx, ctx.accountId, id, true)
    if (!current) throw new AgentError('not_found')
    if (current.is_default) throw new AgentError('default_agent')
    await tx.$executeRaw`DELETE FROM ai_agents WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid`
    await audit(tx, ctx, 'ai.agent_deleted', id, { was_enabled: current.enabled })
  })
}

/** The first free "<name> copy", "<name> copy 2", ... within the name limit. */
export function copyName(name: string, taken: readonly string[]): string {
  const used = new Set(taken.map((n) => n.toLowerCase()))
  for (let n = 1; n < 1000; n++) {
    const suffix = n === 1 ? ' copy' : ` copy ${n}`
    const candidate = `${name.slice(0, AGENT_NAME_MAX - suffix.length).trim()}${suffix}`
    if (!used.has(candidate.toLowerCase())) return candidate
  }
  throw new AgentError('name_taken')
}

/** Copies an agent (admin): same settings, a free "copy" name, switched off, never the default. */
export async function duplicateAgent(ctx: TenantContext, id: string): Promise<AiAgent> {
  assertAdmin(ctx)
  if (!isAgentId(id)) throw new AgentError('not_found')
  const source = await withTenant(ctx, async (tx) => {
    const row = await selectAgent(tx, ctx.accountId, id)
    if (!row) return null
    const agent = toAgent(row, await loadAgentProfileTx(tx, ctx.accountId))
    const names = (await selectAgents(tx, ctx.accountId)).map((r) => r.name)
    return { agent, name: copyName(agent.name, names) }
  })
  if (!source) throw new AgentError('not_found')
  const a = source.agent
  return createAgent(ctx, {
    name: source.name, role: a.role, instructions: a.instructions, tone: a.tone, channels: a.channels,
    hours: a.hours, handoff_rules: a.handoff_rules, instagram_quick_replies: a.instagram_quick_replies,
    ...(a.answer_voice_notes !== undefined ? { answer_voice_notes: a.answer_voice_notes } : {}),
    ...(a.rich_replies !== undefined ? { rich_replies: a.rich_replies } : {}),
    ...(a.selling !== undefined ? { selling: a.selling } : {}),
    ...(a.order_max_minor !== undefined ? { order_max_minor: a.order_max_minor } : {}),
    ...(a.sales_followup_text !== undefined ? { sales_followup_text: a.sales_followup_text } : {}), enabled: false,
  }, { storedHandoffUserId: a.handoff_rules.handoff_user_id, ...(aiRichRepliesEnabled() ? { copyAssetsFrom: id } : {}) })
}

// ------------------------------------------------------------ worker

export type AgentPick =
  | { kind: 'legacy' }
  | { kind: 'agent'; agent: AiAgent }
  /** accountOff: an agent would answer, but every such agent is switched off for this number or account. */
  | { kind: 'none'; accountOff?: true }

/**
 * The conversation's own number, Instagram account or Facebook Page: its row id, or null when
 * it has none. An old WhatsApp conversation with no number is the workspace's
 * default number (else its only connected number), as sending resolves it.
 */
export async function conversationAccountTx(tx: TenantTransaction, accountId: string, conversationId: string):
  Promise<{ channel: AgentChannel; id: string } | null> {
  const [conv] = await tx.$queryRaw<{ channel: string; whatsapp_config_id: string | null; instagram_account_id: string | null; messenger_page_id: string | null }[]>`
    SELECT channel, whatsapp_config_id::text AS whatsapp_config_id, instagram_account_id::text AS instagram_account_id,
      messenger_page_id::text AS messenger_page_id
    FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`
  if (!conv) return null
  // v1.5-i: a website chat has no number or Instagram account (never the default WhatsApp number's choices).
  if (conv.channel === 'webchat') return null
  if (conv.channel === 'messenger') return conv.messenger_page_id ? { channel: 'messenger', id: conv.messenger_page_id } : null
  if (conv.channel === 'instagram') return conv.instagram_account_id ? { channel: 'instagram', id: conv.instagram_account_id } : null
  if (conv.whatsapp_config_id) return { channel: 'whatsapp', id: conv.whatsapp_config_id }
  const numbers = await tx.$queryRaw<{ id: string; is_default: boolean }[]>`
    SELECT id::text AS id, is_default FROM whatsapp_config
    WHERE account_id=${accountId}::uuid AND NOT (status='disconnected' AND access_token='')
    ORDER BY is_default DESC, created_at, id LIMIT 2`
  return numbers[0] && (numbers[0].is_default || numbers.length === 1) ? { channel: 'whatsapp', id: numbers[0].id } : null
}

/** The stored per-account choices for one number, Instagram account or Facebook Page: agent id -> on/off. */
export async function accountBindingsTx(tx: TenantTransaction, accountId: string, account: { channel: AgentChannel; id: string } | null):
  Promise<Map<string, boolean>> {
  if (!account || account.channel === 'webchat') return new Map()
  const rows = account.channel === 'messenger'
    ? await tx.$queryRaw<{ agent_id: string; enabled: boolean }[]>`SELECT agent_id::text AS agent_id, enabled FROM ai_agent_account_bindings
        WHERE account_id=${accountId}::uuid AND messenger_page_id=${account.id}::uuid`
    : account.channel === 'whatsapp'
    ? await tx.$queryRaw<{ agent_id: string; enabled: boolean }[]>`SELECT agent_id::text AS agent_id, enabled FROM ai_agent_account_bindings
        WHERE account_id=${accountId}::uuid AND whatsapp_config_id=${account.id}::uuid`
    : await tx.$queryRaw<{ agent_id: string; enabled: boolean }[]>`SELECT agent_id::text AS agent_id, enabled FROM ai_agent_account_bindings
        WHERE account_id=${accountId}::uuid AND instagram_account_id=${account.id}::uuid`
  return new Map(rows.map((r) => [r.agent_id, r.enabled]))
}

/**
 * The agent that answers this conversation now (worker transaction).
 * 'legacy': the workspace has no agents (the single legacy agent answers);
 * 'none': agents exist but none is on for this channel, this hour and this
 * conversation's number or Instagram account.
 * v2.3-g: on Messenger only an agent an admin chose for the chat's Page answers: no choice means off, never the default.
 */
export async function pickAgentTx(tx: TenantTransaction, accountId: string, channel: AgentChannel, conversationId: string, now: Date = new Date()): Promise<AgentPick> {
  const rows = await selectAgents(tx, accountId)
  if (!rows.length && channel !== 'messenger') return { kind: 'legacy' }
  const bindings = await accountBindingsTx(tx, accountId, await conversationAccountTx(tx, accountId, conversationId))
  if (channel === 'messenger' && ![...bindings.values()].includes(true)) return { kind: 'none', accountOff: true }
  const timeZone = await workspaceTimezone(tx, accountId)
  const [previous] = await tx.$queryRaw<{ agent_id: string | null }[]>`
    SELECT agent_id::text AS agent_id FROM ai_reply_events
    WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND agent_id IS NOT NULL AND outcome='replied'
    ORDER BY created_at DESC LIMIT 1`
  const profile = await loadAgentProfileTx(tx, accountId)
  const agents = rows.map((r) => toAgent(r, profile)).filter((a) => channel !== 'messenger' || bindings.get(a.id) === true)
  const minutes = localMinutes(now, timeZone)
  const pageAgentId = channel === 'webchat' ? await pageAgentIdTx(tx, accountId, conversationId) : null
  const paged = pageAgentId ? agents.find((a) => a.id === pageAgentId && a.enabled && a.channels.includes('webchat') && withinHours(a.hours, minutes)) : undefined
  if (paged) return { kind: 'agent', agent: paged }
  const chosen = chooseAgent(agents, channel, minutes, previous?.agent_id ?? null, bindings)
  if (chosen) return { kind: 'agent', agent: chosen }
  return bindings.size && chooseAgent(agents, channel, minutes, null) ? { kind: 'none', accountOff: true } : { kind: 'none' }
}

/** pickAgentTx on the worker role (the auto-reply path). Throws on a database failure (fail closed). */
export async function pickAgent(accountId: string, channel: AgentChannel, conversationId: string): Promise<AgentPick> {
  return withTenant({ accountId, role: 'owner' }, (tx) => pickAgentTx(tx, accountId, channel, conversationId), getWorkerPrisma())
}
