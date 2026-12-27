import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The real dispatchOnce on a stand-in for outbound_intents.
const h = vi.hoisted(() => ({
  intents: new Map<string, { status: string; result: unknown }>(),
  saveFails: false,
  engineSendText: vi.fn(),
  resolveHoldingMessage: vi.fn(),
}))
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.engineSendText }))
vi.mock('./holding-message', () => ({ resolveHoldingMessage: h.resolveHoldingMessage }))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }))
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({
    $queryRaw: async (sql: TemplateStringsArray, ...v: unknown[]) => {
      const key = String(v[1])
      const row = h.intents.get(key)
      if (sql[0].includes('SELECT')) return row ? [row] : []
      if (row) return []
      h.intents.set(key, { status: 'dispatching', result: null })
      return [{ id: key }]
    },
    $executeRaw: async (sql: TemplateStringsArray, ...v: unknown[]) => {
      if (h.saveFails) throw new Error('db down')
      const accepted = sql[0].includes("'accepted'")
      // The id is the last text: a condition may follow it.
      const id = v.filter((x) => typeof x === 'string').at(-1) as string
      h.intents.set(id, accepted ? { status: 'accepted', result: JSON.parse(String(v[0])) } : { status: String(v[0]), result: null })
      return 1
    },
  }),
}))

import { MetaApiError } from '@/lib/whatsapp/meta-api'
import { handoffIntentKey, sendHandoffMessageOnce } from './handoff-message'

type Send = { beforeSend: () => Promise<void> }
const OWN = 'Thanks, a colleague will reply.'
const HOLDING = 'Workspace holding text.'
const KEY = `acct-1:${handoffIntentKey('wamid.1')}`
const stillOwned = vi.fn(async () => {})
const args = (over: Partial<Parameters<typeof sendHandoffMessageOnce>[0]> = {}) => ({
  accountId: 'acct-1', userId: 'u', conversationId: 'c', contactId: 'k', inboundMessageId: 'wamid.1',
  rules: { handoff_message_mode: 'custom' as const, handoff_message: OWN }, instagramSend: null, stillOwned, ...over,
})
let logs: string
beforeEach(() => {
  vi.clearAllMocks()
  h.intents.clear()
  h.saveFails = false
  stillOwned.mockReset().mockResolvedValue(undefined)
  h.resolveHoldingMessage.mockResolvedValue(HOLDING)
  h.engineSendText.mockReset().mockImplementation(async (a: Send) => { await a.beforeSend(); return { whatsapp_message_id: 'out-1' } })
  logs = ''
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { logs += JSON.stringify(a) })
})
afterEach(() => {
  expect(logs).not.toContain(OWN)
  expect(logs).not.toContain(HOLDING)
  vi.restoreAllMocks()
})

describe('sendHandoffMessageOnce', () => {
  it('sends the own text, or the workspace holding message, marked as an AI message', async () => {
    expect(await sendHandoffMessageOnce(args())).toBe('sent')
    expect(h.engineSendText).toHaveBeenCalledWith(expect.objectContaining({ text: OWN, aiGenerated: true }))
    expect(h.intents.get(KEY)?.status).toBe('accepted')
    expect(await sendHandoffMessageOnce(args({ inboundMessageId: 'wamid.2', rules: { handoff_message_mode: 'workspace' } }))).toBe('sent')
    expect(h.engineSendText).toHaveBeenLastCalledWith(expect.objectContaining({ text: HOLDING }))
  })

  it('a second call for the same inbound sends nothing more', async () => {
    await sendHandoffMessageOnce(args())
    expect(await sendHandoffMessageOnce(args())).toBe('sent')
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('does nothing without a message choice or an inbound id', async () => {
    expect(await sendHandoffMessageOnce(args({ rules: { handoff_to: 'queue' } }))).toBe('not_sent')
    expect(await sendHandoffMessageOnce(args({ inboundMessageId: null }))).toBe('not_sent')
    expect(stillOwned).not.toHaveBeenCalled()
    expect(h.intents.size).toBe(0)
  })

  it('ownership lost before the claim creates no intent; lost in the last check is a certain "not sent"', async () => {
    stillOwned.mockRejectedValueOnce(new Error('stale'))
    expect(await sendHandoffMessageOnce(args())).toBe('not_sent')
    expect(h.intents.size).toBe(0)
    stillOwned.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('stale'))
    expect(await sendHandoffMessageOnce(args())).toBe('not_sent')
    expect(h.intents.get(KEY)?.status).toBe('failed')
  })

  it('an error before the last check is never reported as an unknown send', async () => {
    h.engineSendText.mockRejectedValueOnce(new Error('contact not found'))
    expect(await sendHandoffMessageOnce(args())).toBe('not_sent')
    expect(h.intents.get(KEY)?.status).toBe('failed')
  })

  it('a timeout is uncertain, stays for review and is not sent again', async () => {
    h.engineSendText.mockImplementationOnce(async (a: Send) => { await a.beforeSend(); throw new Error('timeout') })
    expect(await sendHandoffMessageOnce(args())).toBe('uncertain')
    expect(h.intents.get(KEY)?.status).toBe('unknown')
    expect(await sendHandoffMessageOnce(args())).toBe('uncertain')
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('a message Meta took is not called unsent when its result cannot be saved', async () => {
    h.saveFails = true
    expect(await sendHandoffMessageOnce(args())).toBe('uncertain')
  })

  it("Meta's refusal is not sent; a stand-down between two number spellings is not an unknown send", async () => {
    h.engineSendText.mockImplementationOnce(async (a: Send) => { await a.beforeSend(); throw Object.assign(Object.create(MetaApiError.prototype), { httpStatus: 400 }) })
    expect(await sendHandoffMessageOnce(args())).toBe('not_sent')
    h.intents.clear()
    stillOwned.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('stale'))
    h.engineSendText.mockImplementationOnce(async (a: Send) => { await a.beforeSend(); await a.beforeSend() })
    expect(await sendHandoffMessageOnce(args())).toBe('not_sent')
    expect(h.intents.get(KEY)?.status).toBe('failed')
  })

  describe('Instagram', () => {
    const ig = {
      prepareInstagramAiReply: vi.fn(async (_a: string, _c: string, text: string) => ({ text }) as never),
      sendInstagramAiReply: vi.fn(async (_p: unknown, o: Partial<Send> = {}) => { await o.beforeSend?.(); return { whatsapp_message_id: 'mid' } }),
      instagramRefusalCode: (e: unknown) => ((e as { code?: string }).code ?? null) as never,
    }
    it('sends through the Instagram sender, and swaps an own text over 1000 bytes for the holding message', async () => {
      expect(await sendHandoffMessageOnce(args({ instagramSend: ig }))).toBe('sent')
      expect(ig.prepareInstagramAiReply).toHaveBeenLastCalledWith('acct-1', 'c', OWN)
      expect(await sendHandoffMessageOnce(args({ instagramSend: ig, inboundMessageId: 'mid.2',
        rules: { handoff_message_mode: 'custom', handoff_message: 'क'.repeat(400) } }))).toBe('sent')
      expect(ig.prepareInstagramAiReply).toHaveBeenLastCalledWith('acct-1', 'c', HOLDING)
      expect(h.engineSendText).not.toHaveBeenCalled()
    })
    it('a refusal claims no intent', async () => {
      ig.prepareInstagramAiReply.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'instagram_window_closed' }))
      expect(await sendHandoffMessageOnce(args({ instagramSend: ig }))).toBe('not_sent')
      expect(h.intents.size).toBe(0)
    })
  })
})
