import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sendTemplateMessage, sendTextMessage } from './meta-api'
import { StagingSendRefusedError } from '@/lib/runtime/staging-guard'

// v1.1-a: in staging every person-addressed WhatsApp send goes through recipientFields, which refuses
// a recipient not on STAGING_ALLOWED_RECIPIENTS before any request is made.

const BASE = { phoneNumberId: 'pn-1', accessToken: 'tok' } as const
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.OK' }] }), { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('WhatsApp sends in staging', () => {
  it('refuses an unlisted number before calling Meta', async () => {
    vi.stubEnv('APP_ENV', 'staging')
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', '+91 98765 43210')
    await expect(sendTextMessage({ ...BASE, to: '919999999999', text: 'hi' })).rejects.toBeInstanceOf(StagingSendRefusedError)
    await expect(sendTemplateMessage({ ...BASE, to: '919999999999', templateName: 'hello' })).rejects.toBeInstanceOf(StagingSendRefusedError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends to a listed number whatever its formatting', async () => {
    vi.stubEnv('APP_ENV', 'staging')
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', '+91 98765 43210')
    await expect(sendTextMessage({ ...BASE, to: '919876543210', text: 'hi' })).resolves.toEqual({ messageId: 'wamid.OK' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('APP_ENV unset: the request body is exactly what it was before', async () => {
    vi.stubEnv('APP_ENV', '')
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', '')
    await sendTextMessage({ ...BASE, to: '919999999999', text: 'hi' })
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(JSON.parse(String(init.body))).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '919999999999', type: 'text', text: { body: 'hi' } })
  })

  it('every function that posts to /messages addresses its recipient through recipientFields', () => {
    const source = readFileSync('src/lib/whatsapp/meta-api.ts', 'utf8')
    const chunks = source.split(/\n(?=(?:export )?(?:async )?function )/)
    const exempt = new Set(['sendTypingIndicator', 'markMessageRead']) // read receipts by message id; no recipient
    const missing = chunks
      .filter((chunk) => chunk.includes('/messages`'))
      .map((chunk) => ({ name: /function (\w+)/.exec(chunk)?.[1] ?? '?', chunk }))
      .filter(({ name, chunk }) => !exempt.has(name) && !chunk.includes('recipientFields('))
      .map(({ name }) => name)
    expect(missing).toEqual([])
  })
})
