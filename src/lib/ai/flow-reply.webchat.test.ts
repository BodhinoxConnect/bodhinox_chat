// left-e: the flow AI step on a website chat a person owns. The send refuses such a chat, so the step leaves by its
// hand-over port before the daily limits are counted, the plan's AI messages are held or the model is called.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiConfig } from './types'

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  generateOpenAi: vi.fn(),
  reserveAi: vi.fn(),
  limitWebchatAi: vi.fn(),
  sendWebchat: vi.fn(),
  engineSendText: vi.fn(),
  dispatchOnce: vi.fn(),
}))

const config: AiConfig = {
  provider: 'openai', model: 'm', baseUrl: null, apiKey: 'k', systemPrompt: null, isActive: true,
  autoReplyEnabled: false, instagramAutoReplyEnabled: false, autoReplyMaxPerConversation: 5, handoffAgentId: null, embeddingsApiKey: null,
}
vi.mock('./admin-client', async () => {
  const { createFakeDb } = await import('@/lib/flows/fake-db.test-helper')
  return { databaseAdmin: () => ({ ...createFakeDb(h.tables), rpc: async () => ({ data: true, error: null }) }) }
})
vi.mock('./config', () => ({ loadAiConfig: async () => config }))
vi.mock('./context', () => ({ buildConversationContext: async () => [{ role: 'user', content: 'Do you ship to Lisbon?' }] }))
vi.mock('./providers/openai', () => ({ generateOpenAi: h.generateOpenAi }))
vi.mock('./unanswered', () => ({ recordUnanswered: vi.fn() }))
vi.mock('./agent-profile', async (original) => ({
  ...(await original<typeof import('./agent-profile')>()),
  loadAgentProfileTx: async () => null,
}))
vi.mock('@/lib/db/tenant', () => ({ withTenant: (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => [] }) }))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ worker: true }) }))
vi.mock('./budget', () => ({ reserveAi: h.reserveAi, settleAi: async () => {}, failAi: async () => {}, chatTokenEstimate: () => 1 }))
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.engineSendText, conversationNumberDisconnected: async () => false }))
vi.mock('@/lib/jobs/dispatch', async (original) => ({ ...(await original<typeof import('@/lib/jobs/dispatch')>()), dispatchOnce: h.dispatchOnce }))
vi.mock('@/lib/webchat/limits', () => ({ limitWebchatAi: h.limitWebchatAi }))
vi.mock('./webchat-send', async (original) => ({
  ...(await original<typeof import('./webchat-send')>()),
  webchatAiReady: async () => ({ widgetId: 'w-1', dailyCap: 10 }),
  sendWebchatAiReply: h.sendWebchat,
}))

import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { runFlowAiReply, type RunFlowAiReplyArgs } from './flow-reply'
import { WebchatAiRefusal } from './webchat-send'

const args: RunFlowAiReplyArgs = {
  accountId: 'acct-1', userId: 'u-1', conversationId: 'cv-1', contactId: 'ct-1', intentKey: 'flow:run-1:ask_ai:0:0',
  config: { use_knowledge: false, next_node_key: 'done', handoff_next: 'human' },
}

beforeEach(() => {
  vi.clearAllMocks()
  __resetRateLimitForTests()
  for (const key of ['WEBCHAT_ENABLED', 'WEBCHAT_FLOWS_ENABLED', 'WEBCHAT_AI_ENABLED']) vi.stubEnv(key, 'true')
  h.tables = {
    conversations: [{ id: 'cv-1', account_id: 'acct-1', contact_id: 'ct-1', channel: 'webchat', bot_paused: false, assigned_agent_id: null,
      ai_autoreply_disabled: false, ai_reply_count: 0, last_customer_message_at: new Date().toISOString() }],
    ai_usage_log: [],
  }
  h.generateOpenAi.mockResolvedValue({ text: 'Yes, in 3 days.', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
  h.reserveAi.mockResolvedValue({})
  h.limitWebchatAi.mockResolvedValue(null)
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'wamid.ai' })
  h.dispatchOnce.mockImplementation(async (_account: string, _key: string, send: () => Promise<unknown>) => send())
})
afterEach(() => { vi.unstubAllEnvs() })

describe('runFlowAiReply on website chat', () => {
  it('answers a chat nobody is assigned to', async () => {
    expect(await runFlowAiReply(args)).toMatchObject({ kind: 'answered', text: 'Yes, in 3 days.' })
    expect(h.limitWebchatAi).toHaveBeenCalledTimes(1)
  })

  it('an assigned chat: no daily-cap use, no charge, no model call', async () => {
    h.tables.conversations[0].assigned_agent_id = 'human-1'
    expect(await runFlowAiReply(args)).toEqual({ kind: 'unavailable', reason: 'person_assigned' })
    expect(h.limitWebchatAi).not.toHaveBeenCalled()
    expect(h.reserveAi).not.toHaveBeenCalled()
    expect(h.generateOpenAi).not.toHaveBeenCalled()
    expect(h.dispatchOnce).not.toHaveBeenCalled()
  })

  it('a person assigned while the model writes is still caught by the send', async () => {
    h.generateOpenAi.mockImplementation(async () => {
      h.tables.conversations[0].assigned_agent_id = 'human-1'
      return { text: 'Yes, in 3 days.', usage: null }
    })
    h.sendWebchat.mockRejectedValue(new WebchatAiRefusal('stale'))
    expect(await runFlowAiReply(args)).toEqual({ kind: 'unavailable', reason: 'send_failed' })
    expect(h.sendWebchat).toHaveBeenCalledTimes(1)
  })

  it('WhatsApp is unchanged: an assigned chat is still answered', async () => {
    Object.assign(h.tables.conversations[0], { channel: 'whatsapp', assigned_agent_id: 'human-1' })
    expect(await runFlowAiReply(args)).toMatchObject({ kind: 'answered' })
  })
})
