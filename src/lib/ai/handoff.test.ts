import { describe, it, expect, vi, beforeEach } from 'vitest'

const alert = vi.hoisted(() => vi.fn<(input: unknown) => Promise<'alerted' | 'skipped'>>(async () => 'alerted'))
vi.mock('@/lib/inbox/handoff-reminder', () => ({ alertHandoffUnassigned: alert }))

import type { DataClient } from '@/lib/data/types'
import { buildHandoffSummary, pauseConversationForStaff } from './handoff'

describe('buildHandoffSummary', () => {
  it('notes the reply count and quotes the last customer message', () => {
    const summary = buildHandoffSummary({
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello! How can I help?' },
        { role: 'user', content: 'I want a refund' },
      ],
      replyCount: 2,
    })
    expect(summary).toBe(
      '🤖 AI agent handed off after 2 replies. Last customer message: “I want a refund”',
    )
  })

  it('uses the singular "reply" for a count of one', () => {
    const summary = buildHandoffSummary({
      messages: [{ role: 'user', content: 'help' }],
      replyCount: 1,
    })
    expect(summary).toContain('after 1 reply.')
  })

  it('says "without replying" when the bot bailed on the first inbound', () => {
    const summary = buildHandoffSummary({
      messages: [{ role: 'user', content: 'agent please' }],
      replyCount: 0,
    })
    expect(summary).toContain('handed off without replying.')
    expect(summary).toContain('“agent please”')
  })

  it('picks the most recent customer turn, ignoring assistant turns', () => {
    const summary = buildHandoffSummary({
      messages: [
        { role: 'user', content: 'first' },
        { role: 'user', content: 'second' },
        { role: 'assistant', content: 'a reply' },
      ],
      replyCount: 1,
    })
    expect(summary).toContain('“second”')
  })

  it('collapses whitespace and truncates a long message', () => {
    const long = 'x'.repeat(300)
    const summary = buildHandoffSummary({
      messages: [{ role: 'user', content: long }],
      replyCount: 0,
    })
    expect(summary).toContain('…')
    // 160-char cap on the quote; the whole note stays well under 250.
    expect(summary.length).toBeLessThan(250)
  })

  it('degrades gracefully when there is no customer message', () => {
    const summary = buildHandoffSummary({
      messages: [{ role: 'assistant', content: 'greeting' }],
      replyCount: 0,
    })
    expect(summary).toBe('🤖 AI agent handed off without replying.')
  })
})

describe('buildHandoffSummary with a safety reason', () => {
  it('tells staff why the AI stood down', () => {
    expect(buildHandoffSummary({ messages: [], replyCount: 0, reason: 'sensitive_topic' }))
      .toBe('🤖 AI agent handed off without replying. Sensitive or health topic: route to qualified staff.')
    expect(buildHandoffSummary({ messages: [{ role: 'user', content: 'ok' }], replyCount: 1, reason: 'guard_blocked' }))
      .toBe('🤖 AI agent handed off after 1 reply. Its answer was withheld by a safety check: please reply yourself. Last customer message: “ok”')
  })
})

describe('pauseConversationForStaff: unassigned handoff alert (v1.1-d)', () => {
  const ACCOUNT = '11111111-1111-4111-8111-111111111111'
  const CONVERSATION = '22222222-2222-4222-8222-222222222222'
  const CONTACT = '33333333-3333-4333-8333-333333333333'
  const AGENT = '44444444-4444-4444-8444-444444444444'

  /** A fake DataClient whose update chain resolves to the next queued result. */
  function fakeDb(results: ({ error: unknown } | Error)[]) {
    const updates: Record<string, unknown>[] = []
    const chain = (result: { error: unknown } | Error) => {
      const query: Record<string, unknown> = {}
      for (const method of ['eq', 'is', 'gt']) query[method] = () => query
      query.then = (resolve: (value: unknown) => void, reject: (error: unknown) => void) =>
        result instanceof Error ? reject(result) : resolve(result)
      return query
    }
    const db = {
      from: () => ({
        update: (row: Record<string, unknown>) => {
          updates.push({ ...row })
          return chain(results.shift() ?? { error: null })
        },
      }),
    } as unknown as DataClient
    return { db, updates }
  }
  const args = { accountId: ACCOUNT, conversationId: CONVERSATION, contactId: CONTACT, summary: 'note' }

  beforeEach(() => { alert.mockReset(); alert.mockResolvedValue('alerted') })

  it('alerts once with the same handoffAt it wrote when nobody is assigned', async () => {
    const { db, updates } = fakeDb([{ error: null }])
    await pauseConversationForStaff(db, args)
    expect(alert).toHaveBeenCalledTimes(1)
    expect(alert).toHaveBeenCalledWith({
      accountId: ACCOUNT, conversationId: CONVERSATION, contactId: CONTACT, handoffAt: updates[0].ai_handoff_at,
    })
    expect(typeof updates[0].ai_handoff_at).toBe('string')
  })

  it('does not alert when the handoff agent is assigned', async () => {
    const { db, updates } = fakeDb([{ error: null }])
    await pauseConversationForStaff(db, { ...args, handoffAgentId: AGENT })
    expect(updates[0].assigned_agent_id).toBe(AGENT)
    expect(alert).not.toHaveBeenCalled()
  })

  it('alerts after the refused-assignee retry leaves the chat unassigned', async () => {
    const { db, updates } = fakeDb([{ error: { message: 'assignee refused' } }, { error: null }])
    await pauseConversationForStaff(db, { ...args, handoffAgentId: AGENT })
    expect(updates).toHaveLength(2)
    expect(updates[1]).not.toHaveProperty('assigned_agent_id')
    expect(updates[1].ai_handoff_at).toBe(updates[0].ai_handoff_at)
    expect(alert).toHaveBeenCalledTimes(1)
    expect((alert.mock.calls[0][0] as { handoffAt: string }).handoffAt).toBe(updates[1].ai_handoff_at)
  })

  it('does not alert when the update fails', async () => {
    const { db } = fakeDb([{ error: { message: 'boom' } }])
    await pauseConversationForStaff(db, args)
    expect(alert).not.toHaveBeenCalled()
    const thrown = fakeDb([new Error('network')])
    await pauseConversationForStaff(thrown.db, args)
    expect(alert).not.toHaveBeenCalled()
  })

  it('never throws when the alert throws', async () => {
    alert.mockRejectedValueOnce(new Error('alert down'))
    const { db } = fakeDb([{ error: null }])
    await expect(pauseConversationForStaff(db, args)).resolves.toBeUndefined()
    expect(alert).toHaveBeenCalledTimes(1)
  })
})
