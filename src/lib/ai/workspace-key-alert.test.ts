// v1.3-c, the pure parts and the promise that recording never throws. The database side is in the
// integration test of the same name.
import { afterEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ withTenant: vi.fn(), log: vi.fn() }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }))
vi.mock('./log', () => ({ logAiEvent: h.log }))

import { AiError } from './types'
import {
  clearWorkspaceKeyFailures, FIXABLE_KEY_CODES, keyFailureDedupeKey, keyFailureNotice, recordWorkspaceKeyFailure, shouldAlertKeyFailure,
  TRANSIENT_KEY_CODES, workspaceKeyFailureCode,
} from './workspace-key-alert'

const ACCOUNT = '11111111-1111-4111-8111-111111111111'
const failure = (code: string) => new AiError('Provider said: secret customer text', { code, status: 400 })
const CODES = [...FIXABLE_KEY_CODES, ...TRANSIENT_KEY_CODES]

afterEach(() => vi.clearAllMocks())

describe('workspaceKeyFailureCode', () => {
  it.each(CODES)('records %s', (code) => expect(workspaceKeyFailureCode(failure(code))).toBe(code))
  it.each(['ai_disabled', 'content_blocked', 'empty_response', 'key_not_configured', 'unsupported_provider'])('ignores %s', (code) =>
    expect(workspaceKeyFailureCode(failure(code))).toBeNull())
  it('ignores anything that is not an AiError', () => {
    expect(workspaceKeyFailureCode(new Error('invalid_key'))).toBeNull()
    expect(workspaceKeyFailureCode('invalid_key')).toBeNull()
  })
})

describe('shouldAlertKeyFailure', () => {
  it.each(FIXABLE_KEY_CODES)('alerts on the third %s in the window', (code) => {
    expect(shouldAlertKeyFailure(code, 2, 2)).toBe(false)
    expect(shouldAlertKeyFailure(code, 3, 3)).toBe(true)
    expect(shouldAlertKeyFailure(code, 10, 1)).toBe(true)
  })
  it.each(TRANSIENT_KEY_CODES)('alerts on the tenth %s of the day, whatever the window', (code) => {
    expect(shouldAlertKeyFailure(code, 3, 3)).toBe(false)
    expect(shouldAlertKeyFailure(code, 9, 9)).toBe(false)
    expect(shouldAlertKeyFailure(code, 10, 1)).toBe(true)
  })
})

it.each(CODES)('has fixed text for %s', (code) => {
  const { title, body } = keyFailureNotice(code)
  expect(title).toBe('Your AI provider key is failing')
  expect(body).toMatch(/^The provider [^{}$]+\.$/)
})

it('gives an answered error and the OpenRouter codes advice that fits', () => {
  expect(keyFailureNotice('provider_error').body).toContain('or answered with an error')
  expect(workspaceKeyFailureCode(failure('access_denied'))).toBe('access_denied')
  expect(workspaceKeyFailureCode(failure('provider_unavailable'))).toBe('provider_unavailable')
  expect(keyFailureNotice('access_denied')).toEqual(keyFailureNotice('invalid_key'))
  expect(keyFailureNotice('provider_unavailable')).toEqual(keyFailureNotice('provider_error'))
  expect([shouldAlertKeyFailure('access_denied', 3, 3), shouldAlertKeyFailure('provider_unavailable', 3, 3)]).toEqual([true, false])
})

it('shares a dedupe key exactly between the codes that share a text', () => {
  for (const a of CODES) for (const b of CODES) {
    expect(keyFailureDedupeKey(a, '2027-02-15') === keyFailureDedupeKey(b, '2027-02-15'), `${a} / ${b}`)
      .toBe(keyFailureNotice(a).body === keyFailureNotice(b).body)
  }
  expect(keyFailureDedupeKey('timeout', '2027-02-15')).not.toBe(keyFailureDedupeKey('timeout', '2027-02-16'))
})

describe('recording', () => {
  it('does nothing without a usable workspace id or a recorded code', async () => {
    await recordWorkspaceKeyFailure(null, failure('invalid_key'))
    await recordWorkspaceKeyFailure('not-a-uuid', failure('invalid_key'))
    await recordWorkspaceKeyFailure(ACCOUNT, failure('content_blocked'))
    await clearWorkspaceKeyFailures('not-a-uuid')
    expect(h.withTenant).not.toHaveBeenCalled()
  })

  it('never throws when the database fails, and logs codes only', async () => {
    h.withTenant.mockRejectedValue(new Error('db down'))
    await expect(recordWorkspaceKeyFailure(ACCOUNT, failure('invalid_key'))).resolves.toBeUndefined()
    await expect(clearWorkspaceKeyFailures(ACCOUNT)).resolves.toBeUndefined()
    expect(h.log.mock.calls.map(([event]) => event.reason)).toEqual(['workspace_invalid_key', 'alert_record_failed', 'alert_clear_failed'])
    expect(JSON.stringify(h.log.mock.calls)).not.toContain('secret customer text')
  })
})
