// v1.3-c: which failed calls count against the workspace's own key.
import { afterEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ workspace: vi.fn(async () => {}), platform: vi.fn(async () => {}) }))
vi.mock('./workspace-key-alert', () => ({ recordWorkspaceKeyFailure: h.workspace }))
vi.mock('./platform-alert', () => ({ recordPlatformChatFailure: h.platform }))

import { generateReply, setAiTransportForTests } from './generate'
import { AiError, type AiConfig } from './types'

const ACCOUNT = '11111111-1111-4111-8111-111111111111'
const bare: AiConfig = {
  provider: 'openai', model: 'gpt-test', apiKey: 'sk-own', baseUrl: null, systemPrompt: null, isActive: true,
  autoReplyEnabled: true, autoReplyMaxPerConversation: 3, handoffAgentId: null, embeddingsApiKey: null,
}
const own: AiConfig = { ...bare, accountId: ACCOUNT, keyMode: 'own', keySource: 'workspace' }
const refused = new AiError('refused', { code: 'invalid_key', status: 401 })
const reply = (config: AiConfig) => generateReply({ config, systemPrompt: 'Be brief.', messages: [{ role: 'user', content: 'Hi' }] })
const transport = (chat: () => Promise<{ text: string; usage: null }>) =>
  setAiTransportForTests({ chat } as unknown as Parameters<typeof setAiTransportForTests>[0])

afterEach(() => { setAiTransportForTests(null); vi.clearAllMocks() })

it('counts a failure on the own key once and throws the same error', async () => {
  transport(async () => { throw refused })
  await expect(reply(own)).rejects.toBe(refused)
  expect(h.workspace).toHaveBeenCalledTimes(1)
  expect(h.workspace).toHaveBeenCalledWith(ACCOUNT, refused)
  expect(h.platform).not.toHaveBeenCalled()
})

it('records nothing for a call that worked', async () => {
  transport(async () => ({ text: 'Hello', usage: null }))
  expect((await reply(own)).text).toBe('Hello')
  expect(h.workspace).not.toHaveBeenCalled()
})

it.each<[string, AiConfig]>([
  ['a key check (bare config)', bare],
  ["Gemini's server key", { ...own, provider: 'gemini', keySource: 'platform' }],
])('records nothing for %s', async (_name, config) => {
  transport(async () => { throw refused })
  await expect(reply(config)).rejects.toBe(refused)
  expect(h.workspace).not.toHaveBeenCalled()
  expect(h.platform).not.toHaveBeenCalled()
})

it('leaves a Bodhinox AI failure to the platform alert', async () => {
  transport(async () => { throw refused })
  await expect(reply({ ...own, keyMode: 'managed', keySource: 'platform' })).rejects.toBe(refused)
  expect(h.platform).toHaveBeenCalledTimes(1)
  expect(h.workspace).not.toHaveBeenCalled()
})
