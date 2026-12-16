// Bodhinox AI (managed AI PR 5): a failing platform chat key is recorded for the console and thrown
// (the caller hands the chat to a person). Never another model and never the workspace's key. A
// workspace's own key failing records nothing for the platform and is not retried on anything else.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ record: vi.fn(async () => {}) }))
vi.mock('./platform-alert', () => ({ recordPlatformChatFailure: h.record }))

import { generateReply } from './generate'
import { AiError, type AiConfig } from './types'

const ACCOUNT = '11111111-1111-4111-8111-111111111111'
const base: AiConfig = {
  provider: 'openai', model: 'gpt-test', apiKey: 'sk-current', baseUrl: null, systemPrompt: null, isActive: true,
  autoReplyEnabled: true, autoReplyMaxPerConversation: 3, handoffAgentId: null, embeddingsApiKey: null, accountId: ACCOUNT,
}
const managed: AiConfig = { ...base, keyMode: 'managed', keySource: 'platform', previousApiKey: null }
const own: AiConfig = { ...base, keyMode: 'own', keySource: 'workspace' }

const ok = () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Hello' } }] }) }) as unknown as Response
const fail = (status: number) => ({ ok: false, status, json: async () => ({ error: { message: 'no credit balance left' } }) }) as unknown as Response
const args = (config: AiConfig) => ({ config, systemPrompt: 'Be brief.', messages: [{ role: 'user' as const, content: 'Hi' }] })
const keysSent = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.map(([, init]) => String((init as RequestInit).headers && (init as { headers: Record<string, string> }).headers.Authorization))

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  h.record.mockClear()
})
afterEach(() => vi.unstubAllGlobals())

describe('generateReply on Bodhinox AI', () => {
  it('records a platform failure (reason code via AiError) and throws, so the caller hands off', async () => {
    fetchMock.mockResolvedValue(fail(400))
    await expect(generateReply(args(managed))).rejects.toBeInstanceOf(AiError)
    expect(h.record).toHaveBeenCalledTimes(1)
    expect(h.record).toHaveBeenCalledWith(ACCOUNT, expect.any(AiError))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(keysSent(fetchMock)).toEqual(['Bearer sk-current'])
  })

  it('a refused key is retried once on the replaced key during its rotation window', async () => {
    fetchMock.mockResolvedValueOnce(fail(401)).mockResolvedValueOnce(ok())
    const out = await generateReply(args({ ...managed, previousApiKey: 'sk-previous' }))
    expect(out.text).toBe('Hello')
    expect(keysSent(fetchMock)).toEqual(['Bearer sk-current', 'Bearer sk-previous'])
    expect(h.record).not.toHaveBeenCalled()
  })

  it('both keys refused: one alert, no third attempt', async () => {
    fetchMock.mockResolvedValue(fail(401))
    await expect(generateReply(args({ ...managed, previousApiKey: 'sk-previous' }))).rejects.toMatchObject({ code: 'invalid_key' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(h.record).toHaveBeenCalledTimes(1)
  })
})

describe("generateReply on the workspace's own key", () => {
  it('fails without a platform alert and without trying any other key', async () => {
    fetchMock.mockResolvedValue(fail(401))
    await expect(generateReply(args({ ...own, previousApiKey: 'sk-should-not-be-used' }))).rejects.toMatchObject({ code: 'invalid_key' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(keysSent(fetchMock)).toEqual(['Bearer sk-current'])
    expect(h.record).not.toHaveBeenCalled()
  })
})
