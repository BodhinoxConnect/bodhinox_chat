import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ withTenant: vi.fn(), getWorkspaceChannels: vi.fn() }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: mocks.withTenant }))
vi.mock('@/lib/channels/workspace', () => ({ getWorkspaceChannels: mocks.getWorkspaceChannels }))

import { aiFlowGeneratorInstagramEnabled, generatorChannelsFor } from './flow-generator-channels'

const IG = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
}
const on = { ...IG, AI_FLOW_GENERATOR_INSTAGRAM_ENABLED: 'true' }
const tenant = { accountId: 'acc', userId: 'u', role: 'agent' as const }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.withTenant.mockImplementation(async (_t: unknown, op: (tx: unknown) => unknown) => op({}))
})

describe('aiFlowGeneratorInstagramEnabled', () => {
  it('is off unless the switch is exactly true (trimmed) and Instagram is configured', () => {
    expect(aiFlowGeneratorInstagramEnabled({})).toBe(false)
    expect(aiFlowGeneratorInstagramEnabled(IG)).toBe(false)
    for (const bad of ['false', 'TRUE', '1', 'yes', '']) expect(aiFlowGeneratorInstagramEnabled({ ...IG, AI_FLOW_GENERATOR_INSTAGRAM_ENABLED: bad })).toBe(false)
    expect(aiFlowGeneratorInstagramEnabled({ ...on, AI_FLOW_GENERATOR_INSTAGRAM_ENABLED: ' true ' })).toBe(true)
    expect(aiFlowGeneratorInstagramEnabled(on)).toBe(true)
  })

  it('needs Instagram turned on and fully configured', () => {
    expect(aiFlowGeneratorInstagramEnabled({ ...on, INSTAGRAM_ENABLED: 'false' })).toBe(false)
    expect(aiFlowGeneratorInstagramEnabled({ ...on, INSTAGRAM_APP_ID: '' })).toBe(false)
    expect(aiFlowGeneratorInstagramEnabled({ AI_FLOW_GENERATOR_INSTAGRAM_ENABLED: 'true' })).toBe(false)
  })
})

describe('generatorChannelsFor', () => {
  it('answers WhatsApp only, without touching the database, while the switch is off', async () => {
    expect(await generatorChannelsFor(tenant, IG)).toEqual(['whatsapp'])
    expect(mocks.withTenant).not.toHaveBeenCalled()
  })

  it('adds Instagram only when the workspace has it enabled', async () => {
    mocks.getWorkspaceChannels.mockResolvedValueOnce({ enabled: ['whatsapp', 'instagram'] })
    expect(await generatorChannelsFor(tenant, on)).toEqual(['whatsapp', 'instagram'])
    expect(mocks.withTenant).toHaveBeenCalledWith(tenant, expect.any(Function))
    mocks.getWorkspaceChannels.mockResolvedValueOnce({ enabled: ['whatsapp'] })
    expect(await generatorChannelsFor(tenant, on)).toEqual(['whatsapp'])
  })
})
