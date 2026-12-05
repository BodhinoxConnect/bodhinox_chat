// The platform alert row for a failed Bodhinox AI call: a reason code and the workspace id only.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ exec: vi.fn<(...args: unknown[]) => Promise<number>>(async () => 1), logs: [] as unknown[] }))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $executeRaw: h.exec }) }))
vi.mock('./log', () => ({ logAiEvent: (e: unknown) => h.logs.push(e) }))

import { platformFailureCode, recordPlatformChatFailure } from './platform-alert'
import { AiError } from './types'

const ACCOUNT = '11111111-1111-4111-8111-111111111111'
beforeEach(() => { h.exec.mockClear(); h.logs = [] })

describe('recordPlatformChatFailure', () => {
  it('stores the reason code, never the provider message or customer text', async () => {
    await recordPlatformChatFailure(ACCOUNT, new AiError('Anthropic: credit balance too low for "Hi, my card is 9876543210"', { code: 'provider_error' }))
    expect(h.exec).toHaveBeenCalledTimes(1)
    const values = h.exec.mock.calls[0].slice(1)
    expect(values).toEqual([ACCOUNT, 'provider_error'])
    expect(JSON.stringify(h.logs)).not.toContain("9876543210")
  })

  it('maps anything else to unknown, skips the kill switch and never throws', async () => {
    expect(platformFailureCode(new Error('x'))).toBe('unknown')
    expect(platformFailureCode(new AiError('x', { code: 'Bad Code!' }))).toBe('unknown')
    await recordPlatformChatFailure(ACCOUNT, new AiError('off', { code: 'ai_disabled' }))
    await recordPlatformChatFailure('not-a-uuid', new AiError('x', { code: 'invalid_key' }))
    expect(h.exec).not.toHaveBeenCalled()
    h.exec.mockRejectedValueOnce(new Error('db down'))
    await expect(recordPlatformChatFailure(ACCOUNT, new AiError('x', { code: 'invalid_key' }))).resolves.toBeUndefined()
  })
})
