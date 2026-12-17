// What an AI agent does when it hands a chat to a person (v1.5-c): the message the customer gets first, and who
// gets the chat. Pure and client-safe: the agent editor, the setup wizard and the API share these rules.
//
// The choices are optional keys of handoff_rules (ai_agents and ai_agent_profiles) and are stored only when they
// are not the default, so a workspace that never used them keeps the same stored rules.

import { parseHoldingMessage, type HoldingMessageResult } from './holding-message-rules'

export const HANDOFF_MESSAGE_MAX_CHARS = 900
/** 900 characters of any script; WhatsApp allows more. */
export const HANDOFF_MESSAGE_MAX_BYTES = 3600
/** Instagram's text limit. A longer own message is replaced by the workspace holding message there. */
export const INSTAGRAM_MESSAGE_MAX_BYTES = 1000

/** off: silent. workspace: the holding message of AI > Assistant features. custom: this agent's own text. */
export const HANDOFF_MESSAGE_MODES = ['off', 'workspace', 'custom'] as const
export type HandoffMessageMode = (typeof HANDOFF_MESSAGE_MODES)[number]
/** default: the person in the AI settings (or the queue). last_handler: who last handled this customer. */
export const HANDOFF_TARGETS = ['default', 'person', 'queue', 'last_handler'] as const
export type HandoffTarget = (typeof HANDOFF_TARGETS)[number]

/** The stored keys. An absent key is the default. */
export interface HandoffFallbackRules {
  handoff_message_mode?: Exclude<HandoffMessageMode, 'off'>
  /** Only with mode 'custom'. */
  handoff_message?: string
  /** Also send it when the AI stopped for safety (a sensitive topic, or a withheld answer). */
  handoff_message_on_sensitive?: true
  handoff_to?: Exclude<HandoffTarget, 'default'>
  /** Only with handoff_to 'person'. */
  handoff_user_id?: string
}

const FALLBACK_KEYS = ['handoff_message_mode', 'handoff_message', 'handoff_message_on_sensitive', 'handoff_to', 'handoff_user_id'] as const

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length

/** The holding message's rules with this message's longer limits. */
export const parseHandoffMessage = (value: unknown): HoldingMessageResult =>
  parseHoldingMessage(value, { maxChars: HANDOFF_MESSAGE_MAX_CHARS, maxBytes: HANDOFF_MESSAGE_MAX_BYTES })

/** Only the valid choices that are not the default; a malformed one reads as the default and never affects another key. */
export function normalizeFallback(raw: unknown): HandoffFallbackRules {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const out: HandoffFallbackRules = {}
  if (r.handoff_message_mode === 'workspace') out.handoff_message_mode = 'workspace'
  if (r.handoff_message_mode === 'custom') {
    const message = parseHandoffMessage(r.handoff_message)
    if (message.ok && message.value) {
      out.handoff_message_mode = 'custom'
      out.handoff_message = message.value
    }
  }
  if (out.handoff_message_mode && r.handoff_message_on_sensitive === true) out.handoff_message_on_sensitive = true
  if (r.handoff_to === 'queue' || r.handoff_to === 'last_handler') out.handoff_to = r.handoff_to
  if (r.handoff_to === 'person' && typeof r.handoff_user_id === 'string' && UUID.test(r.handoff_user_id)) {
    out.handoff_to = 'person'
    out.handoff_user_id = r.handoff_user_id.toLowerCase()
  }
  return out
}

/** The editor's state. */
export interface HandoffOptions {
  mode: HandoffMessageMode
  message: string
  onSensitive: boolean
  to: HandoffTarget
  userId: string | null
}

export function optionsFromRules(rules: HandoffFallbackRules | null | undefined): HandoffOptions {
  const r = normalizeFallback(rules)
  return {
    mode: r.handoff_message_mode ?? 'off', message: r.handoff_message ?? '', onSensitive: r.handoff_message_on_sensitive === true,
    to: r.handoff_to ?? 'default', userId: r.handoff_user_id ?? null,
  }
}

/** The handoff_rules keys to save. Always all five: the server merges over the stored rules, so a default has to be sent to clear one. */
export function optionsToPatch(o: HandoffOptions): Record<string, unknown> {
  return {
    handoff_message_mode: o.mode,
    handoff_message: o.mode === 'custom' ? o.message : null,
    handoff_message_on_sensitive: o.mode !== 'off' && o.onSensitive,
    handoff_to: o.to,
    handoff_user_id: o.to === 'person' ? o.userId : null,
  }
}

export type HandoffOptionsError = 'message_empty' | 'message_too_long' | 'message_content' | 'person_missing'

export function optionsError(o: HandoffOptions): HandoffOptionsError | null {
  if (o.mode === 'custom') {
    const message = parseHandoffMessage(o.message)
    if (!message.ok) return message.error === 'too_long' ? 'message_too_long' : 'message_content'
    if (!message.value) return 'message_empty'
  }
  return o.to === 'person' && !o.userId ? 'person_missing' : null
}

/** The rules without these choices (the switch is off: stored ones are kept by the merge). */
export function withoutFallbackKeys<T extends object>(rules: T): T {
  return Object.fromEntries(Object.entries(rules).filter(([key]) => !(FALLBACK_KEYS as readonly string[]).includes(key))) as T
}
