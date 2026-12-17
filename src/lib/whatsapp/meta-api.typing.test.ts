import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { markMessageRead, MetaApiError, sendTypingIndicator } from './meta-api'

/**
 * Meta's typing indicator is a field on the read-status update: one
 * POST to /{phone_number_id}/messages both marks the inbound read and
 * shows "typing…" for up to 25 s (or until the business replies). The
 * endpoint answers `{ success: true }` — no message id (issue #527).
 *
 * Docs: https://developers.facebook.com/docs/whatsapp/cloud-api/typing-indicators
 */

let capturedUrl: string | null = null
let capturedInit: RequestInit | null = null

const BASE = { phoneNumberId: 'pn-1', accessToken: 'tok' } as const

beforeEach(() => {
  capturedUrl = null
  capturedInit = null
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      capturedUrl = url
      capturedInit = init
      return new Response(JSON.stringify({ success: true }), { status: 200 })
    }),
  )
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('sendTypingIndicator', () => {
  it('posts the read-status + typing_indicator envelope for the inbound wamid', async () => {
    await sendTypingIndicator({ ...BASE, messageId: 'wamid.inbound-1' })
    expect(capturedUrl).toBe('https://graph.facebook.com/v27.0/pn-1/messages')
    expect(capturedInit?.method).toBe('POST')
    expect(capturedInit?.headers).toMatchObject({
      Authorization: 'Bearer tok',
      'Content-Type': 'application/json',
    })
    expect(JSON.parse(String(capturedInit?.body))).toEqual({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: 'wamid.inbound-1',
      typing_indicator: { type: 'text' },
    })
  })

  it('surfaces Meta error messages so the caller can log them', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({ error: { message: '(#100) Invalid message id', code: 100 } }),
          { status: 400 },
        ),
      ),
    )
    await expect(
      sendTypingIndicator({ ...BASE, messageId: 'wamid.bogus' }),
    ).rejects.toThrow('(#100) Invalid message id')
  })
})

// v1.3-q: the plain read receipt.
describe('markMessageRead', () => {
  it('posts exactly the read status for the inbound wamid, with no typing indicator', async () => {
    await markMessageRead({ ...BASE, messageId: 'wamid.inbound-2' })
    expect(capturedUrl).toBe('https://graph.facebook.com/v27.0/pn-1/messages')
    expect(capturedInit?.method).toBe('POST')
    expect(capturedInit?.headers).toMatchObject({ Authorization: 'Bearer tok', 'Content-Type': 'application/json' })
    expect(JSON.parse(String(capturedInit?.body))).toEqual({
      messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.inbound-2',
    })
  })

  it('throws MetaApiError with the status and code on a refusal', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'no', code: 131009 } }), { status: 400 })))
    const error = await markMessageRead({ ...BASE, messageId: 'wamid.x' }).catch((e) => e)
    expect(error).toBeInstanceOf(MetaApiError)
    expect(error).toMatchObject({ httpStatus: 400, code: 131009 })
  })
})
