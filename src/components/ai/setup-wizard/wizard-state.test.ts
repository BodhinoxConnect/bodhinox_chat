import { describe, expect, it } from 'vitest'
import { AGENT_TONES, agentProfileInputSchema, emptyAgentProfile } from '@/lib/ai/agent-profile'
import { WIZARD_TONES, draftToInput, fullDraftInput, parseKeywords, profileToDraft } from './wizard-state'
import { CONFIDENCE_CHOICES, confidenceChoiceFor, confidenceChoiceValue } from '@/lib/ai/confidence-choices'

describe('setup wizard state', () => {
  it('keeps the client tone list in sync with the server', () => {
    expect([...WIZARD_TONES]).toEqual([...AGENT_TONES])
  })

  it('parses typed keywords into a clean, deduped list', () => {
    expect(parseKeywords(' Refund, MANAGER\nrefund ,, talk  to human ')).toEqual(['refund', 'manager', 'talk to human'])
    expect(parseKeywords('')).toEqual([])
  })

  it('round-trips an empty profile and produces a body the server schema accepts', () => {
    const draft = profileToDraft(emptyAgentProfile())
    expect(draft.keywords).toBe('')
    const body = { ...fullDraftInput({ ...draft, keywords: 'refund', website_url: 'example.com', tone: 'friendly' }), complete_setup: true }
    const parsed = agentProfileInputSchema.safeParse(body)
    expect(parsed.success).toBe(true)
  })

  it('sends only the fields of the current step', () => {
    const draft = profileToDraft(emptyAgentProfile())
    expect(Object.keys(draftToInput(draft, 'greeting'))).toEqual(['greeting'])
    expect(draftToInput(draft, 'knowledge')).toEqual({})
    expect(draftToInput(draft, 'review')).toEqual({})
  })

  it('carries the no-knowledge switch, off by default, in the handoff step', () => {
    const draft = profileToDraft(emptyAgentProfile())
    expect(draft.on_no_knowledge).toBe(false)
    const { handoff_rules } = draftToInput({ ...draft, on_no_knowledge: true }, 'handoff') as { handoff_rules: { on_no_knowledge: boolean } }
    expect(handoff_rules.on_no_knowledge).toBe(true)
    expect(agentProfileInputSchema.safeParse({ handoff_rules }).success).toBe(true)
  })

  it('clamps handoff numbers into the server limits', () => {
    const draft = { ...profileToDraft(emptyAgentProfile()), max_turns_before_handoff: 999, confidence_threshold: Number.NaN }
    const { handoff_rules } = draftToInput(draft, 'handoff') as { handoff_rules: { max_turns_before_handoff: number; confidence_threshold: number } }
    expect(handoff_rules.max_turns_before_handoff).toBe(50)
    expect(handoff_rules.confidence_threshold).toBe(0.35)
    expect(agentProfileInputSchema.safeParse({ handoff_rules }).success).toBe(true)
  })

  it('keeps a saved 0.35 as it is: no forced minimum raises it on save', () => {
    const draft = profileToDraft(emptyAgentProfile())
    expect(draft.confidence_threshold).toBe(0.35)
    const at = (value: number) => (draftToInput({ ...draft, confidence_threshold: value }, 'handoff') as { handoff_rules: { confidence_threshold: number } }).handoff_rules.confidence_threshold
    expect(at(0.35)).toBe(0.35)
    // An older saved value is not rewritten until the user picks a choice.
    expect(at(0.8)).toBe(0.8)
    expect(at(-1)).toBe(0)
    expect(at(4)).toBe(1)
  })

  it('maps three choices to thresholds and saved thresholds to the nearest choice', () => {
    expect(CONFIDENCE_CHOICES.map((c) => [c.key, confidenceChoiceValue(c.key)])).toEqual([
      ['answer_more', 0.35], ['balanced', 0.5], ['only_when_sure', 0.65],
    ])
    for (const c of CONFIDENCE_CHOICES) expect(confidenceChoiceFor(confidenceChoiceValue(c.key))).toBe(c.key)
    expect(confidenceChoiceFor(0)).toBe('answer_more')
    expect(confidenceChoiceFor(0.42)).toBe('answer_more')
    expect(confidenceChoiceFor(0.425)).toBe('answer_more')
    expect(confidenceChoiceFor(0.45)).toBe('balanced')
    expect(confidenceChoiceFor(0.55)).toBe('balanced')
    expect(confidenceChoiceFor(0.6)).toBe('only_when_sure')
    expect(confidenceChoiceFor(0.9)).toBe('only_when_sure')
    expect(confidenceChoiceFor(1)).toBe('only_when_sure')
    expect(confidenceChoiceFor(Number.NaN)).toBe('answer_more')
  })
})

it('sends the hand-over choices only when the deployment offers them (v1.5-c)', () => {
  const profile = emptyAgentProfile()
  const draft = profileToDraft({ ...profile, handoff_rules: { ...profile.handoff_rules, handoff_message_mode: 'workspace', handoff_to: 'queue' } })
  expect(draft.handoff).toMatchObject({ mode: 'workspace', to: 'queue' })
  expect(Object.keys((fullDraftInput(draft) as { handoff_rules: object }).handoff_rules)).toHaveLength(5)
  expect(draftToInput(draft, 'handoff', { fallback: true })).toMatchObject({ handoff_rules: { handoff_message_mode: 'workspace', handoff_message: null, handoff_to: 'queue' } })
  expect(agentProfileInputSchema.safeParse(fullDraftInput(draft, { fallback: true })).success).toBe(true)
})
