// resolveAiRuntime: the provider resolution order (managed AI PR 5, design B steps 1-5).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DataClient } from '@/lib/data/types'

const h = vi.hoisted(() => ({
  platform: null as null | Record<string, unknown>,
  features: { ai_assistant: true } as Record<string, boolean>,
  decrypt: vi.fn((v: string) => `plain:${v}`),
  platformCalls: 0,
}))

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: h.decrypt }))
vi.mock('@/lib/platform/ai', () => ({ platformAiRuntime: async () => { h.platformCalls++; return h.platform } }))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, fn: (tx: unknown) => unknown) => fn({}) }))
vi.mock('@/lib/billing/entitlements', () => ({ getEntitlements: async () => ({ features: h.features, limits: { ai_messages: 300 } }) }))

import { keyConfigured, managedAiSummary, resolveAiRuntime } from './runtime'

const ACCOUNT = '11111111-1111-4111-8111-111111111111'
const PLATFORM = { kind: 'chat', provider: 'anthropic', model: 'claude-haiku-5-5', baseUrl: null, apiKey: 'sk-platform', previousApiKey: 'sk-old', source: 'console' }
const ROW = {
  provider: 'openai', model: 'gpt-x', base_url: null, api_key: 'enc-key', system_prompt: 'Hi', is_active: true,
  auto_reply_enabled: true, instagram_auto_reply_enabled: false, auto_reply_max_per_conversation: 3, handoff_agent_id: null,
  embeddings_api_key: null, key_mode: 'own',
}

function dbReturning(row: Record<string, unknown> | null) {
  const select = vi.fn(() => chain)
  const chain = { from: () => chain, select, eq: () => chain, maybeSingle: () => Promise.resolve({ data: row, error: null }) }
  return { db: chain as unknown as DataClient, select }
}

beforeEach(() => {
  h.platform = { ...PLATFORM }
  h.features = { ai_assistant: true }
  h.decrypt.mockClear()
  h.platformCalls = 0
})
afterEach(() => vi.unstubAllEnvs())

describe('resolveAiRuntime', () => {
  it('1. the deployment switch off: not available, nothing read', async () => {
    vi.stubEnv('AI_ENABLED', 'false')
    const { db, select } = dbReturning(ROW)
    expect(await resolveAiRuntime(db, ACCOUNT)).toBeNull()
    expect(select).not.toHaveBeenCalled()
  })

  it('2. no row, or the master switch off: not available (the playground may skip the switch)', async () => {
    expect(await resolveAiRuntime(dbReturning(null).db, ACCOUNT)).toBeNull()
    expect(await resolveAiRuntime(dbReturning({ ...ROW, is_active: false }).db, ACCOUNT)).toBeNull()
    expect(await resolveAiRuntime(dbReturning({ ...ROW, is_active: false, key_mode: 'managed' }).db, ACCOUNT)).toBeNull()
    expect(await resolveAiRuntime(dbReturning({ ...ROW, is_active: false }).db, ACCOUNT, { requireActive: false })).not.toBeNull()
  })

  it("3. own with a key: the workspace's provider, model and key, keySource 'workspace'; the platform is never read", async () => {
    const config = await resolveAiRuntime(dbReturning(ROW).db, ACCOUNT)
    expect(config).toMatchObject({ provider: 'openai', model: 'gpt-x', apiKey: 'plain:enc-key', keySource: 'workspace', keyMode: 'own', accountId: ACCOUNT })
    expect(h.platformCalls).toBe(0)
  })

  it("3. a row from before key_mode existed behaves as 'own' (deploy changes nothing)", async () => {
    const { key_mode: _unused, ...legacy } = ROW
    void _unused
    expect(await resolveAiRuntime(dbReturning(legacy).db, ACCOUNT)).toMatchObject({ apiKey: 'plain:enc-key', keySource: 'workspace' })
  })

  it("3. own on Gemini runs on the server key and records keySource 'platform'", async () => {
    vi.stubEnv('GEMINI_API_KEY', 'server-gemini')
    const config = await resolveAiRuntime(dbReturning({ ...ROW, provider: 'gemini', api_key: null }).db, ACCOUNT)
    expect(config).toMatchObject({ provider: 'gemini', apiKey: 'server-gemini', keySource: 'platform', keyMode: 'own' })
  })

  it('3. own without a usable key never falls back to the platform key', async () => {
    vi.stubEnv('GEMINI_API_KEY', '')
    expect(await resolveAiRuntime(dbReturning({ ...ROW, provider: 'gemini', api_key: null }).db, ACCOUNT)).toBeNull()
    expect(h.platformCalls).toBe(0)
  })

  it("4. managed: the platform chat settings, keySource 'platform'; the workspace's stored key is not decrypted", async () => {
    const config = await resolveAiRuntime(dbReturning({ ...ROW, key_mode: 'managed' }).db, ACCOUNT)
    expect(config).toMatchObject({
      provider: 'anthropic', model: 'claude-haiku-5-5', apiKey: 'sk-platform', previousApiKey: 'sk-old', keySource: 'platform', keyMode: 'managed',
      systemPrompt: 'Hi', autoReplyEnabled: true,
    })
    expect(h.decrypt).not.toHaveBeenCalledWith('enc-key')
  })

  it('4. managed needs a plan with the AI assistant', async () => {
    h.features = { ai_assistant: false }
    expect(await resolveAiRuntime(dbReturning({ ...ROW, key_mode: 'managed' }).db, ACCOUNT)).toBeNull()
  })

  it('5. managed without platform chat settings: not configured, never the workspace key', async () => {
    h.platform = null
    expect(await resolveAiRuntime(dbReturning({ ...ROW, key_mode: 'managed' }).db, ACCOUNT)).toBeNull()
    expect(h.decrypt).not.toHaveBeenCalledWith('enc-key')
  })
})

describe('managedAiSummary', () => {
  it('reports availability, the provider name and plan credits, never a key', async () => {
    const s = await managedAiSummary(ACCOUNT)
    expect(s).toEqual({ available: true, provider: 'anthropic', planCredits: 300, includesAi: true })
    expect(JSON.stringify(s)).not.toContain('sk-')
    h.platform = null
    expect((await managedAiSummary(ACCOUNT)).available).toBe(false)
  })
})

describe('keyConfigured (status lines: Agents, Channels, helpers)', () => {
  it('counts Bodhinox AI as set up only while the platform chat settings exist', async () => {
    expect(await keyConfigured({ provider: 'anthropic', key_mode: 'managed', has_key: false })).toBe(true)
    h.platform = null
    expect(await keyConfigured({ provider: 'openai', key_mode: 'managed', has_key: true })).toBe(false)
    expect(await keyConfigured({ provider: 'openai', key_mode: 'own', has_key: true })).toBe(true)
    expect(await keyConfigured({ provider: 'openai', key_mode: 'own', has_key: false })).toBe(false)
    expect(await keyConfigured(null)).toBe(false)
  })
})
