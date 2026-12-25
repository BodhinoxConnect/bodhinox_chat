// Pure state helpers for the AI agent setup wizard (no React, unit tested).
import type { AgentProfile, AgentTone, HandoffRules } from '@/lib/ai/agent-profile'
import { optionsFromRules, optionsToPatch, type HandoffOptions } from '@/lib/ai/handoff-options'
import { storedConfidenceThreshold } from '@/lib/ai/confidence-choices'

/** Mirrors AGENT_TONES; kept here so the client bundle never imports the server module. */
export const WIZARD_TONES = ['friendly', 'professional', 'concise', 'enthusiastic', 'formal'] as const satisfies readonly AgentTone[]

export const WIZARD_STEPS = ['business', 'instructions', 'greeting', 'handoff', 'knowledge', 'review'] as const
export type WizardStep = (typeof WIZARD_STEPS)[number]

/** Suggestions for the business type field; any free text is accepted. */
export const BUSINESS_TYPE_SUGGESTIONS = [
  'ecommerce', 'restaurant', 'education', 'healthcare', 'real_estate', 'travel', 'salon', 'services', 'other',
] as const

export interface WizardDraft {
  website_url: string
  business_name: string
  business_type: string
  instructions: string
  tone: AgentTone | null
  greeting: string
  /** Comma or newline separated, as typed. */
  keywords: string
  on_low_confidence: boolean
  confidence_threshold: number
  on_no_knowledge: boolean
  max_turns_before_handoff: number
  /** The hand-over message and who gets the chat (v1.5-c); sent only with `fallback`. */
  handoff: HandoffOptions
}

export function profileToDraft(p: AgentProfile): WizardDraft {
  return {
    website_url: p.website_url ?? '',
    business_name: p.business_name ?? '',
    business_type: p.business_type ?? '',
    instructions: p.instructions ?? '',
    tone: p.tone,
    greeting: p.greeting ?? '',
    keywords: p.handoff_rules.keywords.join(', '),
    on_low_confidence: p.handoff_rules.on_low_confidence,
    // Kept as saved (no minimum); the wizard shows it as the nearest of three choices.
    confidence_threshold: storedConfidenceThreshold(p.handoff_rules.confidence_threshold),
    on_no_knowledge: p.handoff_rules.on_no_knowledge,
    max_turns_before_handoff: p.handoff_rules.max_turns_before_handoff,
    handoff: optionsFromRules(p.handoff_rules),
  }
}

/** Split typed keywords on commas/newlines, trim, lower-case and dedupe (the server normalises again). */
export function parseKeywords(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(/[,\n]/)) {
    const k = raw.trim().toLowerCase().replace(/\s+/g, ' ')
    if (k && !out.includes(k)) out.push(k)
  }
  return out
}

const clampInt = (n: number, min: number, max: number) => (Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : min)

/** The PUT /api/ai/agent-profile body for the fields one step edits. `fallback`: the deployment offers the hand-over choices. */
export function draftToInput(d: WizardDraft, step: WizardStep, opts: { fallback?: boolean } = {}): Record<string, unknown> {
  switch (step) {
    case 'business':
      return { website_url: d.website_url, business_name: d.business_name, business_type: d.business_type }
    case 'instructions':
      return { instructions: d.instructions, tone: d.tone }
    case 'greeting':
      return { greeting: d.greeting }
    case 'handoff': {
      const rules: HandoffRules = {
        keywords: parseKeywords(d.keywords),
        on_low_confidence: d.on_low_confidence,
        confidence_threshold: storedConfidenceThreshold(d.confidence_threshold),
        on_no_knowledge: d.on_no_knowledge,
        max_turns_before_handoff: clampInt(d.max_turns_before_handoff, 0, 50),
      }
      return { handoff_rules: opts.fallback ? { ...rules, ...optionsToPatch(d.handoff) } : rules }
    }
    default:
      return {}
  }
}

/** Everything the wizard edits, for the final save. */
export function fullDraftInput(d: WizardDraft, opts: { fallback?: boolean } = {}): Record<string, unknown> {
  return {
    ...draftToInput(d, 'business'),
    ...draftToInput(d, 'instructions'),
    ...draftToInput(d, 'greeting'),
    ...draftToInput(d, 'handoff', opts),
  }
}
