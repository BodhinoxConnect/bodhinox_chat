// Pure helpers for the AI page's Agents tab (unit-tested; no React, no fetch).

import { optionsError, optionsFromRules, optionsToPatch, type HandoffFallbackRules, type HandoffOptions } from '@/lib/ai/handoff-options'
import { moneyInputText, parseMoneyInput } from '@/lib/format/money-input'

export const AGENT_ROLES = ['sales', 'support', 'bookings', 'orders', 'general'] as const
export type AgentRole = (typeof AGENT_ROLES)[number]
export const AGENT_TONES = ['friendly', 'professional', 'concise', 'enthusiastic', 'formal'] as const
export type AgentTone = (typeof AGENT_TONES)[number]
export const AGENT_CHANNELS = ['whatsapp', 'instagram', 'webchat', 'messenger'] as const
export type AgentChannel = (typeof AGENT_CHANNELS)[number]
export type HoursMode = 'always' | 'during' | 'outside'
/** Instagram quick replies under an agent's answers: at most 3, each at most 20 characters (Meta's limit). */
export const QUICK_REPLIES_MAX = 3
export const QUICK_REPLY_TITLE_MAX = 20

export interface AgentView {
  id: string
  name: string
  role: AgentRole
  instructions: string | null
  tone: AgentTone | null
  channels: AgentChannel[]
  hours: { mode: HoursMode; from: string | null; to: string | null }
  handoff_rules: { keywords: string[]; on_low_confidence: boolean; confidence_threshold: number; on_no_knowledge?: boolean; max_turns_before_handoff: number } & HandoffFallbackRules
  instagram_quick_replies?: string[]
  answer_voice_notes?: boolean
  rich_replies?: boolean
  selling?: boolean
  /** v1.5-g: the payment link limit (store currency, minor units); null = off. Present only while order taking is on. */
  order_max_minor?: number | null
  sales_followup_text?: string | null
  enabled: boolean
  is_default: boolean
  position: number
  stats: { handled: number; solved: number } | null
  /** The read-only stand-in for the legacy agent (no row yet): no switch, edit or menu; tested without an id. */
  synthetic?: boolean
}

/** GET /api/ai/agents `voice_notes`: 'transcripts_off' while the workspace does not write voice notes out. */
export type VoiceNotes = 'ready' | 'transcripts_off'

export type AgentFilter = 'all' | 'on' | 'off'

/** Agents matching the On/Off filter and a search over name, role and instructions. */
export function filterAgents(agents: readonly AgentView[], filter: AgentFilter, query: string, roleLabel: (role: AgentRole) => string): AgentView[] {
  const q = query.trim().toLowerCase()
  return agents.filter((a) => (filter === 'all' || (filter === 'on') === a.enabled)
    && (!q || `${a.name} ${roleLabel(a.role)} ${a.instructions ?? ''}`.toLowerCase().includes(q)))
}

/** Share of handled conversations solved without a person (0..100), or null with none handled. */
export function solvedPct(stats: AgentView['stats']): number | null {
  if (!stats || stats.handled <= 0) return null
  return Math.round((Math.min(stats.solved, stats.handled) / stats.handled) * 100)
}

export interface AgentForm {
  name: string
  role: AgentRole
  instructions: string
  tone: AgentTone | null
  channels: AgentChannel[]
  keywords: string
  maxTurns: string
  unsure: boolean
  /** Hand off when nothing in knowledge matched. */
  noKnowledge: boolean
  /** The hand-over message and who gets the chat (v1.5-c). */
  handoff: HandoffOptions
  mode: HoursMode
  from: string
  to: string
  /** Always QUICK_REPLIES_MAX slots; empty slots are skipped on save. */
  quickReplies: string[]
  /** The agent answers voice notes (v1.5-b). */
  answerVoiceNotes: boolean
  /** The agent may answer with buttons, lists and its chosen messages (v1.5-d). */
  richReplies: boolean
  /** The agent may show products and send a filled cart link (v1.5-f). */
  selling: boolean
  /** "Payment links up to", as typed in the store currency; empty = off (v1.5-g). */
  orderMax: string
  /** The follow-up message; empty = none (v1.5-g). */
  salesFollowupText: string
  /** v1.5-i: an existing agent answers in the website chat (sent as `webchat` only when changed). */
  webchat: boolean
}

/** The longest follow-up message (ai_agents_sales_followup_text_check). */
export const FOLLOWUP_MAX = 300
/** The largest payment link limit in minor units (ai_agents_order_max_minor_check). */
const ORDER_MAX_MINOR = 1_000_000_000_000

export type AgentFormErrors = Partial<Record<'name' | 'goal' | 'channels' | 'maxTurns' | 'hours' | 'quickReplies' | 'handoff' | 'orderMax' | 'followup', true>>

/** The filled slots, trimmed; null when one is too long or two are the same (ignoring case). */
export function quickRepliesFrom(slots: readonly string[]): string[] | null {
  const titles = slots.map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
  if (titles.length > QUICK_REPLIES_MAX || titles.some((t) => [...t].length > QUICK_REPLY_TITLE_MAX)) return null
  return new Set(titles.map((t) => t.toLowerCase())).size === titles.length ? titles : null
}

/** The limit as the input shows it, in the store currency; empty when off or the currency is unknown. */
function orderMaxText(minor: number | null | undefined, currency: string | null | undefined): string {
  if (minor === null || minor === undefined || !currency) return ''
  try { return moneyInputText(minor, currency) } catch { return '' }
}

/** `currency`: the store currency (GET /api/ai/agents `store_currency`), for the payment link limit. */
export function formFrom(agent: AgentView | null, currency?: string | null): AgentForm {
  return {
    name: agent?.name ?? '',
    role: agent?.role ?? 'sales',
    instructions: agent?.instructions ?? '',
    tone: agent ? agent.tone : 'friendly',
    channels: agent ? [...agent.channels] : ['whatsapp'],
    keywords: (agent?.handoff_rules.keywords ?? []).join(', '),
    maxTurns: String(agent?.handoff_rules.max_turns_before_handoff ?? 6),
    unsure: agent?.handoff_rules.on_low_confidence ?? true,
    noKnowledge: agent?.handoff_rules.on_no_knowledge ?? false,
    handoff: optionsFromRules(agent?.handoff_rules),
    mode: agent?.hours.mode ?? 'always',
    from: agent?.hours.from ?? '09:00',
    to: agent?.hours.to ?? '19:00',
    quickReplies: Array.from({ length: QUICK_REPLIES_MAX }, (_, i) => agent?.instagram_quick_replies?.[i] ?? ''),
    answerVoiceNotes: agent?.answer_voice_notes ?? false,
    richReplies: agent?.rich_replies ?? false,
    selling: agent?.selling ?? false,
    orderMax: orderMaxText(agent?.order_max_minor, currency),
    salesFollowupText: agent?.sales_followup_text ?? '',
    webchat: agent?.channels.includes('webchat') ?? false,
  }
}

/**
 * Validates the editor and builds the request body. The default agent's
 * instructions may be empty (the workspace profile keeps its own). `channels:
 * false` (editing): the body leaves channels alone; "Where this agent answers"
 * keeps them. `fallback`: the deployment offers the hand-over choices, so they
 * are checked and sent; without it the body never mentions them. `voice`: the
 * same for "Answer voice notes". `richReplies`: the same for "Buttons and ready-made messages", `selling` for
 * "Let the AI show products and send a cart link". `orderTaking` (v1.5-g): the same for "Payment links up to" and
 * "Follow-up message", with the store currency the limit is typed in. `webchat` (v1.5-i, editing): the agent's stored
 * website chat choice; the body carries `webchat` only when the toggle changed it.
 */
export function formToBody(form: AgentForm, opts: { isDefault: boolean; takenNames: readonly string[]; channels?: boolean; fallback?: boolean; voice?: boolean; richReplies?: boolean; selling?: boolean;
  orderTaking?: { currency: string | null }; webchat?: boolean }):
  { ok: true; body: Record<string, unknown> } | { ok: false; errors: AgentFormErrors } {
  const errors: AgentFormErrors = {}
  const name = form.name.replace(/\s+/g, ' ').trim()
  if (!name || name.length > 60 || opts.takenNames.some((n) => n.toLowerCase() === name.toLowerCase())) errors.name = true
  if (!opts.isDefault && !form.instructions.trim()) errors.goal = true
  const withChannels = opts.channels !== false
  if (withChannels && !form.channels.length) errors.channels = true
  const turns = Number(form.maxTurns)
  if (!/^\d+$/.test(form.maxTurns.trim()) || !Number.isInteger(turns) || turns < 0 || turns > 50) errors.maxTurns = true
  if (form.mode !== 'always' && (!/^\d\d:\d\d$/.test(form.from) || !/^\d\d:\d\d$/.test(form.to) || form.from >= form.to)) errors.hours = true
  const quickReplies = quickRepliesFrom(form.quickReplies)
  if (!quickReplies) errors.quickReplies = true
  if (opts.fallback && optionsError(form.handoff)) errors.handoff = true
  let orderMax: number | null = null
  if (opts.orderTaking && form.orderMax.trim()) {
    try {
      if (!opts.orderTaking.currency) throw new Error('no currency')
      orderMax = parseMoneyInput(form.orderMax, opts.orderTaking.currency)
      if (orderMax <= 0 || orderMax > ORDER_MAX_MINOR) errors.orderMax = true
    } catch {
      errors.orderMax = true
    }
  }
  const followup = form.salesFollowupText.trim()
  if (opts.orderTaking && followup.length > FOLLOWUP_MAX) errors.followup = true
  if (Object.keys(errors).length) return { ok: false, errors }
  return {
    ok: true,
    body: {
      name,
      role: form.role,
      instructions: form.instructions.trim() || null,
      tone: form.tone,
      ...(withChannels ? { channels: AGENT_CHANNELS.filter((c) => form.channels.includes(c)) } : {}),
      hours: form.mode === 'always' ? { mode: 'always' } : { mode: form.mode, from: form.from, to: form.to },
      handoff_rules: {
        keywords: form.keywords.split(',').map((k) => k.trim()).filter(Boolean).slice(0, 50),
        max_turns_before_handoff: turns,
        on_low_confidence: form.unsure,
        on_no_knowledge: form.noKnowledge,
        ...(opts.fallback ? optionsToPatch(form.handoff) : {}),
      },
      instagram_quick_replies: quickReplies ?? [],
      ...(opts.voice ? { answer_voice_notes: form.answerVoiceNotes } : {}),
      ...(opts.richReplies ? { rich_replies: form.richReplies } : {}),
      ...(opts.selling ? { selling: form.selling } : {}),
      ...(opts.orderTaking ? { order_max_minor: orderMax, sales_followup_text: followup || null } : {}),
      ...(!withChannels && opts.webchat !== undefined && form.webchat !== opts.webchat ? { webchat: form.webchat } : {}),
    },
  }
}

// Words that point a one-sentence description at a role (English, Spanish, Portuguese, Korean).
const ROLE_WORDS: readonly [AgentRole, readonly string[]][] = [
  ['bookings', ['book', 'appointment', 'reserv', 'schedul', 'salon', 'clinic', 'consult', 'cita', 'agend', 'marca', '예약', '상담']],
  ['orders', ['order', 'deliver', ' ship','track', 'invoice', 'pedido', 'entrega', 'envío', 'envio', 'factura', '주문', '배송']],
  ['support', ['support', 'help', 'issue', 'problem', 'refund', 'complain', 'soporte', 'suporte', 'ayuda', 'ajuda', 'reembolso', '지원', '문의', '환불']],
  ['sales', ['sell', 'sale', 'buy', 'price', 'lead', 'demo', 'offer', 'venta', 'vend', 'compr', 'precio', 'preço', '판매', '구매', '가격']],
]

/**
 * A starting point for a new agent from one sentence about the business or
 * goal (no AI call): the role its words point at, Instagram when it names
 * Instagram, and the sentence itself as the start of the instructions.
 */
export function draftFromSentence(sentence: string): { role: AgentRole; channels: AgentChannel[]; goal: string } | null {
  const goal = sentence.replace(/\s+/g, ' ').trim()
  if (!goal) return null
  const text = ` ${goal.toLowerCase()} `
  const role = ROLE_WORDS.find(([, words]) => words.some((w) => text.includes(w)))?.[0] ?? 'general'
  const channels: AgentChannel[] = text.includes('instagram') || text.includes('인스타') ? ['whatsapp', 'instagram'] : ['whatsapp']
  return { role, channels, goal }
}

/** Starter messages for the test chat, per role (translation keys under AiStudio.test.starters). */
export const STARTER_KEYS: Record<AgentRole, readonly string[]> = {
  sales: ['sales1', 'sales2', 'sales3'],
  support: ['support1', 'support2', 'support3'],
  bookings: ['bookings1', 'bookings2', 'bookings3'],
  orders: ['orders1', 'orders2', 'orders3'],
  general: ['general1', 'general2', 'general3'],
}
