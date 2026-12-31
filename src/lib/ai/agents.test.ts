import { afterEach, describe, expect, it, vi } from 'vitest'

const pageAgent = vi.hoisted(() => ({ id: vi.fn<() => Promise<string | null>>(async () => null) }))
vi.mock('@/lib/webchat/agent-rules-store', () => ({ pageAgentIdTx: () => pageAgent.id() }))

import {
  AgentError, AGENT_NAME_MAX, parseQuickReplies, toAgent, agentProfileFor, chooseAgent, copyName, isAgentId, legacyAgent, LEGACY_AGENT_ID, localMinutes, parseAgentInput, withinHours,
  pickAgentTx, type AgentChoice, type AgentRow,
} from './agents'
import type { TenantTransaction } from '@/lib/db/tenant'
import type { AgentProfile } from './agent-profile'

const agent = (id: string, over: Partial<AgentChoice> = {}): AgentChoice => ({
  id, enabled: true, channels: ['whatsapp'], hours: { mode: 'always', from: null, to: null }, ...over,
})

describe('parseAgentInput', () => {
  it('needs a name and instructions to create', () => {
    expect(() => parseAgentInput({ name: 'Sales' }, true)).toThrow(AgentError)
    expect(parseAgentInput({ name: '  Sales   desk ', instructions: 'Sell' }, true)).toMatchObject({ name: 'Sales desk', instructions: 'Sell' })
  })

  it('rejects unknown fields, an empty edit and bad channels', () => {
    expect(() => parseAgentInput({ name: 'A', instructions: 'x', is_default: true }, true)).toThrow(AgentError)
    expect(() => parseAgentInput({}, false)).toThrow(AgentError)
    expect(() => parseAgentInput({ channels: [] }, false)).toThrow(AgentError)
    expect(() => parseAgentInput({ channels: ['sms'] }, false)).toThrow(AgentError)
    expect(() => parseAgentInput({ name: 'x'.repeat(AGENT_NAME_MAX + 1) }, false)).toThrow(AgentError)
  })

  it('keeps channels in a fixed order and normalises hours', () => {
    expect(parseAgentInput({ channels: ['instagram', 'whatsapp'] }, false).channels).toEqual(['whatsapp', 'instagram'])
    expect(parseAgentInput({ hours: { mode: 'always', from: '09:00', to: '10:00' } }, false).hours).toEqual({ mode: 'always', from: null, to: null })
    expect(parseAgentInput({ hours: { mode: 'during', from: '09:00', to: '18:30' } }, false).hours).toEqual({ mode: 'during', from: '09:00', to: '18:30' })
  })

  it('refuses hours without times or with the end before the start', () => {
    expect(() => parseAgentInput({ hours: { mode: 'during' } }, false)).toThrow(AgentError)
    expect(() => parseAgentInput({ hours: { mode: 'outside', from: '18:00', to: '09:00' } }, false)).toThrow(AgentError)
    expect(() => parseAgentInput({ hours: { mode: 'during', from: '24:00', to: '25:00' } }, false)).toThrow(AgentError)
  })
})

describe('working hours', () => {
  const day = { mode: 'during' as const, from: '09:00', to: '18:00' }
  it('covers from inclusive, to exclusive', () => {
    expect(withinHours(day, 9 * 60)).toBe(true)
    expect(withinHours(day, 18 * 60)).toBe(false)
    expect(withinHours({ ...day, mode: 'outside' }, 18 * 60)).toBe(true)
    expect(withinHours({ ...day, mode: 'outside' }, 12 * 60)).toBe(false)
    expect(withinHours({ mode: 'always', from: null, to: null }, 3)).toBe(true)
  })

  it('reads local minutes in the workspace time zone and falls back to UTC', () => {
    const at = new Date('2026-11-13T10:15:00Z')
    expect(localMinutes(at, 'UTC')).toBe(10 * 60 + 15)
    expect(localMinutes(at, 'Asia/Kolkata')).toBe(15 * 60 + 45)
    expect(localMinutes(at, 'Not/AZone')).toBe(10 * 60 + 15)
  })
})

describe('chooseAgent', () => {
  it('picks exactly one agent: the first eligible in order', () => {
    const list = [agent('a', { enabled: false }), agent('b', { channels: ['instagram'] }), agent('c'), agent('d')]
    expect(chooseAgent(list, 'whatsapp', 600, null)?.id).toBe('c')
    expect(chooseAgent(list, 'instagram', 600, null)?.id).toBe('b')
  })

  it('keeps the previous agent while it is still eligible', () => {
    const list = [agent('a'), agent('b')]
    expect(chooseAgent(list, 'whatsapp', 600, 'b')?.id).toBe('b')
    expect(chooseAgent([agent('a'), agent('b', { enabled: false })], 'whatsapp', 600, 'b')?.id).toBe('a')
  })

  it('hands over between a daytime and an after-hours agent', () => {
    const list = [
      agent('day', { hours: { mode: 'during', from: '09:00', to: '18:00' } }),
      agent('night', { hours: { mode: 'outside', from: '09:00', to: '18:00' } }),
    ]
    expect(chooseAgent(list, 'whatsapp', 10 * 60, 'night')?.id).toBe('day')
    expect(chooseAgent(list, 'whatsapp', 20 * 60, 'day')?.id).toBe('night')
  })

  it('returns null when no agent is on for the channel and hour', () => {
    expect(chooseAgent([agent('a', { enabled: false })], 'whatsapp', 600, null)).toBeNull()
    expect(chooseAgent([], 'whatsapp', 600, null)).toBeNull()
  })
  it('honours per-account bindings: an off row excludes, an explicit choice beats the default', () => {
    const list = [agent('def'), agent('sales'), agent('night', { hours: { mode: 'during', from: '18:00', to: '23:00' } })]
    // No rows for the account: exactly the old rule.
    expect(chooseAgent(list, 'whatsapp', 600, null, new Map())?.id).toBe('def')
    // Switched off for this account: the next agent answers.
    expect(chooseAgent(list, 'whatsapp', 600, null, new Map([['def', false]]))?.id).toBe('sales')
    // Chosen for this account: wins over the default agent that is earlier in the list.
    expect(chooseAgent(list, 'whatsapp', 600, null, new Map([['sales', true]]))?.id).toBe('sales')
    // ...and over the agent that already answered, which covers the account only by default.
    expect(chooseAgent(list, 'whatsapp', 600, 'def', new Map([['sales', true]]))?.id).toBe('sales')
    // Hours still apply to a chosen agent: outside them the default covers.
    expect(chooseAgent(list, 'whatsapp', 600, null, new Map([['night', true]]))?.id).toBe('def')
    expect(chooseAgent(list, 'whatsapp', 19 * 60, null, new Map([['night', true]]))?.id).toBe('night')
    // Every agent switched off for the account: nobody answers.
    expect(chooseAgent(list, 'whatsapp', 600, null, new Map([['def', false], ['sales', false], ['night', false]]))).toBeNull()
    // A chosen agent that is off on the Agents tab never answers.
    expect(chooseAgent([agent('a'), agent('b', { enabled: false })], 'whatsapp', 600, null, new Map([['b', true]]))?.id).toBe('a')
  })
})

describe('agentProfileFor', () => {
  const rules = { keywords: ['refund'], on_low_confidence: false, confidence_threshold: 0.5, on_no_knowledge: false, max_turns_before_handoff: 3 }
  const profile = { business_name: 'Shop', instructions: 'Workspace', tone: 'formal', handoff_rules: rules } as unknown as AgentProfile

  it('gives the default agent the workspace profile unchanged', () => {
    expect(agentProfileFor(profile, { is_default: true, instructions: 'x', tone: 'concise', handoff_rules: rules })).toBe(profile)
    expect(agentProfileFor(null, { is_default: true, instructions: 'x', tone: null, handoff_rules: rules })).toBeNull()
  })

  it('shows the legacy agent before any row exists as a read-only default on every channel and hour', () => {
    const legacy = legacyAgent(profile, new Date('2026-11-13T00:00:00Z'))
    expect(legacy).toMatchObject({
      id: LEGACY_AGENT_ID, synthetic: true, is_default: true, enabled: true, channels: ['whatsapp', 'instagram'],
      hours: { mode: 'always', from: null, to: null }, instructions: 'Workspace', tone: 'formal', handoff_rules: rules,
    })
    // No agent route accepts its id, so it can never be edited, switched or deleted by mistake.
    expect(isAgentId(legacy.id)).toBe(false)
    expect(legacyAgent(null)).toMatchObject({ instructions: null, tone: null })
  })

  it('keeps business details and swaps instructions, tone and rules for other agents', () => {
    const own = { ...rules, keywords: ['human'] }
    const merged = agentProfileFor(profile, { is_default: false, instructions: 'Bookings only', tone: 'concise', handoff_rules: own })
    expect(merged).toMatchObject({ business_name: 'Shop', instructions: 'Bookings only', tone: 'concise', handoff_rules: own })
    expect(agentProfileFor(null, { is_default: false, instructions: 'Hi', tone: null, handoff_rules: own })).toMatchObject({ business_name: null, instructions: 'Hi' })
  })
})

describe('copyName', () => {
  it('finds the first free copy name, case-insensitively', () => {
    expect(copyName('Sales', ['Sales'])).toBe('Sales copy')
    expect(copyName('Sales', ['Sales', 'sales COPY'])).toBe('Sales copy 2')
  })

  it('stays within the name limit', () => {
    const long = 'x'.repeat(AGENT_NAME_MAX)
    expect(copyName(long, []).length).toBeLessThanOrEqual(AGENT_NAME_MAX)
  })
})

describe('Instagram quick replies (agent input)', () => {
  const parse = (list: unknown) => parseAgentInput({ instagram_quick_replies: list }, false).instagram_quick_replies

  it('trims each title and keeps up to 3', () => {
    expect(parse(['  See   prices ', 'Book a visit', 'Talk to us'])).toEqual(['See prices', 'Book a visit', 'Talk to us'])
    expect(parse([])).toEqual([])
    // 20 characters is Meta's limit; an emoji counts once.
    expect(parse(['x'.repeat(20), '😀'.repeat(20)])).toEqual(['x'.repeat(20), '😀'.repeat(20)])
  })

  it.each([
    ['more than 3', ['a', 'b', 'c', 'd']],
    ['an empty title', ['a', '   ']],
    ['a title over 20 characters', ['x'.repeat(21)]],
    ['two titles that are the same', ['Prices', ' prices ']],
    ['a non-string title', [1]],
    ['a payload object (the operator writes titles only)', [{ title: 'a', payload: 'x' }]],
    ['not a list', 'Prices'],
  ])('refuses %s', (_label, list) => {
    expect(() => parse(list)).toThrow(AgentError)
  })

  it('reads a stored list defensively', () => {
    expect(parseQuickReplies(['A', 'B'])).toEqual(['A', 'B'])
    expect(parseQuickReplies(null)).toEqual([])
    expect(parseQuickReplies(['a', 'b', 'c', 'd'])).toEqual([])
    expect(legacyAgent(null).instagram_quick_replies).toEqual([])
    const row = {
      id: 'a', name: 'Maya', role: 'sales', instructions: 'x', tone: null, channels: ['instagram'], hours_mode: 'always',
      hours_from: null, hours_to: null, handoff_rules: {}, enabled: true, is_default: false, position: 0,
      created_at: new Date(0), updated_at: new Date(0),
    }
    expect(toAgent(row, null).instagram_quick_replies).toEqual([])
    expect(toAgent({ ...row, instagram_quick_replies: ['Prices'] }, null).instagram_quick_replies).toEqual(['Prices'])
  })
})

describe('answer voice notes (v1.5-b)', () => {
  afterEach(() => { vi.unstubAllEnvs() })
  it('is an option of the agent only while the switch is on', () => {
    expect(parseAgentInput({ answer_voice_notes: true }, false)).toEqual({})
    vi.stubEnv('AI_VOICE_REPLIES_ENABLED', 'true')
    expect(parseAgentInput({ answer_voice_notes: true }, false)).toEqual({ answer_voice_notes: true })
    expect(() => parseAgentInput({ answer_voice_notes: 'yes' }, false)).toThrow(AgentError)
  })
})

describe('selling (v1.5-f)', () => {
  const row = {
    id: 'a', name: 'Maya', role: 'sales', instructions: 'x', tone: null, channels: ['whatsapp'], hours_mode: 'always',
    hours_from: null, hours_to: null, handoff_rules: {}, enabled: true, is_default: false, position: 0,
    created_at: new Date(0), updated_at: new Date(0), rich_replies: true, selling: true,
  }
  afterEach(() => { vi.unstubAllEnvs() })

  it('with the switch off, `selling` is dropped from input and absent from the view', () => {
    vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true')
    vi.stubEnv('AI_SELLING_ENABLED', '')
    expect(parseAgentInput({ name: 'A', instructions: 'x', selling: true }, true)).not.toHaveProperty('selling')
    expect(() => parseAgentInput({ selling: true }, false)).not.toThrow()
    expect(toAgent(row, null)).not.toHaveProperty('selling')
    expect(legacyAgent(null)).not.toHaveProperty('selling')
    // Rich replies off turns selling off too.
    vi.stubEnv('AI_RICH_REPLIES_ENABLED', '')
    vi.stubEnv('AI_SELLING_ENABLED', 'true')
    expect(toAgent(row, null)).not.toHaveProperty('selling')
  })

  it('with the switch on, it is kept and shown', () => {
    vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true')
    vi.stubEnv('AI_SELLING_ENABLED', 'true')
    expect(parseAgentInput({ selling: true }, false)).toEqual({ selling: true })
    expect(() => parseAgentInput({ selling: 'yes' }, false)).toThrow(AgentError)
    expect(toAgent(row, null).selling).toBe(true)
    expect(toAgent({ ...row, selling: undefined }, null).selling).toBe(false)
    expect(legacyAgent(null).selling).toBe(false)
  })
})

describe('website chat (v1.5-i)', () => {
  afterEach(() => { vi.unstubAllEnvs() })
  const on = () => { vi.stubEnv('WEBCHAT_ENABLED', 'true'); vi.stubEnv('WEBCHAT_AI_ENABLED', 'true') }
  it('accepts all three channels while the switch is on, in a fixed order', () => {
    on()
    expect(parseAgentInput({ name: 'A', instructions: 'x', channels: ['webchat', 'instagram', 'whatsapp'] }, true).channels)
      .toEqual(['whatsapp', 'instagram', 'webchat'])
    expect(parseAgentInput({ name: 'A', instructions: 'x', channels: ['webchat'] }, true).channels).toEqual(['webchat'])
    expect(legacyAgent(null).channels).toEqual(['whatsapp', 'instagram', 'webchat'])
  })
  it('drops website chat while the switch is off, and refuses a list left empty', () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true')
    vi.stubEnv('WEBCHAT_AI_ENABLED', '')
    expect(parseAgentInput({ name: 'A', instructions: 'x', channels: ['whatsapp', 'webchat'] }, true).channels).toEqual(['whatsapp'])
    expect(() => parseAgentInput({ name: 'A', instructions: 'x', channels: ['webchat'] }, true)).toThrow(AgentError)
    expect(legacyAgent(null).channels).toEqual(['whatsapp', 'instagram'])
  })
  it('an edit gains or loses website chat only through `webchat`, and only while the switch is on', () => {
    expect(parseAgentInput({ webchat: true }, false)).toEqual({})
    expect(() => parseAgentInput({ webchat: 'yes' }, false)).toThrow(AgentError)
    // `channels` on an edit sets WhatsApp and Instagram only.
    on()
    expect(parseAgentInput({ webchat: true }, false)).toEqual({ webchat: true })
    expect(parseAgentInput({ channels: ['whatsapp', 'webchat'] }, false).channels).toEqual(['whatsapp'])
    expect(() => parseAgentInput({ channels: ['webchat'] }, false)).toThrow(AgentError)
    // Never on create.
    expect(parseAgentInput({ name: 'A', instructions: 'x', webchat: true }, true)).not.toHaveProperty('webchat')
  })
})

describe('Messenger (v2.3-g)', () => {
  afterEach(() => { vi.unstubAllEnvs() })
  it('is accepted on a new agent only while the server switch is on, never by an edit', () => {
    vi.stubEnv('MESSENGER_AUTOMATION_ENABLED', '')
    expect(parseAgentInput({ name: 'A', instructions: 'x', channels: ['whatsapp', 'messenger'] }, true).channels).toEqual(['whatsapp'])
    expect(legacyAgent(null).channels).not.toContain('messenger')
    vi.stubEnv('MESSENGER_ENABLED', 'true')
    vi.stubEnv('MESSENGER_AUTOMATION_ENABLED', 'true')
    expect(parseAgentInput({ name: 'A', instructions: 'x', channels: ['messenger', 'whatsapp'] }, true).channels).toEqual(['whatsapp', 'messenger'])
    expect(parseAgentInput({ channels: ['whatsapp', 'messenger'] }, false).channels).toEqual(['whatsapp'])
  })
})

describe('page agents in pickAgentTx (v1.5-j)', () => {
  const ACCOUNT = '11111111-1111-4111-8111-111111111111'
  const CONV = '22222222-2222-4222-8222-222222222222'
  const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const row = (id: string, position: number, over: Partial<AgentRow> = {}): AgentRow => ({
    id, name: id, role: 'general', instructions: 'x', tone: null, channels: ['whatsapp', 'instagram', 'webchat'], hours_mode: 'always',
    hours_from: null, hours_to: null, handoff_rules: {}, instagram_quick_replies: [], enabled: true, is_default: position === 0, position,
    created_at: new Date(0), updated_at: new Date(0), ...over,
  })
  // A fake transaction: the agents list, the conversation's channel, the workspace zone, the previous agent and the profile.
  const tx = (rows: AgentRow[], previous: string | null, channel = 'webchat') => ({
    $queryRawUnsafe: async () => rows,
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join('?')
      if (sql.includes('FROM conversations')) return [{ channel, whatsapp_config_id: null, instagram_account_id: null }]
      if (sql.includes('FROM whatsapp_config')) return []
      if (sql.includes('workspace_inbox_settings')) return [{ timezone: 'UTC' }]
      if (sql.includes('ai_reply_events')) return previous ? [{ agent_id: previous }] : []
      return []
    },
  }) as unknown as TenantTransaction
  const pick = async (rows: AgentRow[], previous: string | null, channel: 'webchat' | 'whatsapp' | 'instagram' = 'webchat') => {
    const result = await pickAgentTx(tx(rows, previous, channel), ACCOUNT, channel, CONV, new Date('2026-12-18T12:00:00Z'))
    return result.kind === 'agent' ? result.agent.id : result.kind
  }

  afterEach(() => { pageAgent.id.mockReset(); pageAgent.id.mockResolvedValue(null) })

  it('prefers the page rule\'s agent over the agent that answered before', async () => {
    pageAgent.id.mockResolvedValue(B)
    expect(await pick([row(A, 0), row(B, 1)], A)).toBe(B)
  })

  it('falls back to the usual pick when the page agent is off, out of hours, lacks website chat, or no rule names one', async () => {
    pageAgent.id.mockResolvedValue(B)
    expect(await pick([row(A, 0), row(B, 1, { enabled: false })], null)).toBe(A)
    expect(await pick([row(A, 0), row(B, 1, { hours_mode: 'during', hours_from: '01:00', hours_to: '02:00' })], null)).toBe(A)
    expect(await pick([row(A, 0), row(B, 1, { channels: ['whatsapp'] })], null)).toBe(A)
    pageAgent.id.mockResolvedValue(null)
    expect(await pick([row(A, 0), row(B, 1)], B)).toBe(B)
    expect(await pick([row(A, 0), row(B, 1)], null)).toBe(A)
  })

  it('never asks for a page agent on WhatsApp or Instagram, nor without agents', async () => {
    pageAgent.id.mockResolvedValue(B)
    expect(await pick([row(A, 0), row(B, 1)], null, 'whatsapp')).toBe(A)
    expect(await pick([row(A, 0), row(B, 1)], null, 'instagram')).toBe(A)
    expect(pageAgent.id).not.toHaveBeenCalled()
    expect(await pick([], null)).toBe('legacy')
    expect(pageAgent.id).not.toHaveBeenCalled()
  })
})
