import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DataClient } from '@/lib/data/types'
import { isAiTap } from './ai-tap'

let rows: Record<string, Record<string, unknown>>
let failing: boolean
let filters: [string, unknown][]
const db = { from: () => {
  let id = ''
  const b = { select: () => b, eq: (k: string, v: unknown) => { filters.push([k, v]); if (k === 'id') id = String(v); return b },
    maybeSingle: async () => (failing ? { data: null, error: { message: 'down' } } : { data: rows[id] ?? null, error: null }) }
  return b
} } as unknown as DataClient
const tap = (interactiveReplyId: string | null) => isAiTap(db, { accountId: 'a', conversationId: 'c', messageId: 'in', interactiveReplyId })

beforeEach(() => {
  vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true')
  rows = { in: { reply_to_message_id: 'parent' }, parent: { sender_type: 'bot', ai_generated: true } }
  failing = false
  filters = []
})
afterEach(() => vi.unstubAllEnvs())

it('is false without a read while the switch is off, for typed text and for a workflow button', async () => {
  expect(await tap(null)).toBe(false)
  expect(await tap('qr_token')).toBe(false)
  vi.stubEnv('AI_RICH_REPLIES_ENABLED', '')
  expect(await tap('ai:b1')).toBe(false)
  expect(await tap('order')).toBe(false)
  expect(filters).toEqual([])
})
it("knows the AI's own ids without a read", async () => {
  expect(await tap('ai:b1')).toBe(true)
  expect(await tap('ai:r10')).toBe(true)
  expect(await tap('ai:order:11111111-1111-4111-8111-111111111111:49900')).toBe(true)
  expect(filters).toEqual([])
})
it('asks who sent the tapped message for any other id, inside this workspace and chat', async () => {
  expect(await tap('order')).toBe(true)
  expect(filters).toEqual([['account_id', 'a'], ['conversation_id', 'c'], ['id', 'in'], ['account_id', 'a'], ['conversation_id', 'c'], ['id', 'parent']])
  rows.parent = { sender_type: 'bot', ai_generated: false }
  expect(await tap('ai:x1')).toBe(false)
  rows.parent = { sender_type: 'agent', ai_generated: true }
  expect(await tap('order')).toBe(false)
  rows.in = { reply_to_message_id: null }
  expect(await tap('order')).toBe(false)
})
it('throws when the messages cannot be read', async () => {
  failing = true
  await expect(tap('order')).rejects.toThrow('lookup failed')
})
