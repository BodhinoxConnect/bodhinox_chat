vi.mock('@/lib/auth/session', () => ({ requireSession: async () => ({ userId: 'user-1', accountId: 'acct-1', role: callerRole, sessionId: 'session-1' }) }));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const claimOnAgentReply = vi.hoisted(() => vi.fn(async () => true))
vi.mock('@/lib/inbox/lifecycle', () => ({ claimOnAgentReply }))
const manualBlock = vi.hoisted(() => ({ block: null as null | 'blocked' | 'demo' }))
vi.mock('@/lib/platform/lifecycle', () => ({ manualReplyBlock: async () => manualBlock.block }))
const storeDemoReply = vi.hoisted(() => vi.fn(async (): Promise<{ messageId: string } | null> => ({ messageId: 'demo-msg-1' })))
vi.mock('@/lib/platform/demo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/platform/demo')>()),
  storeDemoReply,
}))
// Per-channel team access: the numbers the caller may send from (null = every number).
const channelAccess = vi.hoisted(() => ({ allowed: null as string[] | null, webchat: false }))
vi.mock('@/lib/inbox/channel-access', () => ({
  channelAccessFor: async () => (channelAccess.allowed
    ? { restricted: true, whatsapp: new Set(channelAccess.allowed), instagram: new Set(), webchat: channelAccess.webchat } : { restricted: false }),
  allowsNumber: (access: { restricted: boolean; whatsapp?: Set<string> }, id: string) => !access.restricted || !!access.whatsapp?.has(id),
  allowsConversation: (access: { restricted: boolean; webchat?: boolean }, row: { channel?: string | null }) =>
    !access.restricted || (row.channel === 'webchat' && access.webchat === true),
}))
// v1.2-w3: the website chat branch stores the reply through composer-send (mocked here).
const webchatSend = vi.hoisted(() => ({ fn: null as null | ((input: Record<string, unknown>) => Promise<{ messageId: string }>) }))
vi.mock('@/lib/webchat/composer-send', () => {
  class WebchatSendError extends Error {
    constructor(readonly code: string, readonly status: number) { super(code) }
  }
  return { WebchatSendError, sendWebchatFromComposer: vi.fn((input: Record<string, unknown>) => webchatSend.fn!(input)) }
})
// v2.3-f: the Messenger branch sends through composer-send (mocked here; composer-send.integration.test.ts has the real one).
const messengerSend = vi.hoisted(() => vi.fn())
vi.mock('@/lib/messenger/composer-send', () => ({ sendMessengerFromComposer: messengerSend }))
// A Messenger message always has a client_request_id. Its chat is not in send_requests (safe-resend.integration.test.ts has the database).
vi.mock('@/lib/inbox/send-requests', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/inbox/send-requests')>()), findSendRequest: async () => null, claimSendRequest: async () => null,
}))
// S12: a saved reply's file; its own rules are in api/quick-replies/media.integration.test.ts.
const replyMedia = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined))
vi.mock('@/lib/inbox/quick-reply-media', () => ({ assertReplyMediaSendable: replyMedia }))
const logContactActivity = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@/lib/contacts/profile', () => ({ logContactActivity }))
// A03 (235): agent-name.integration.test.ts has the real one.
const getCustomerName = vi.hoisted(() => vi.fn())
vi.mock('@/lib/settings/member-preferences', () => ({ getCustomerName }))

// ---------------------------------------------------------------------------
// Tests for the `contact_id` send path (issue #296): sending an approved
// template to a single contact from the Contact detail view. The route must
// find-or-create the contact's conversation server-side, then run the normal
// send + persistence path — no inbound message required to bootstrap a thread.
// ---------------------------------------------------------------------------

// Records of what the route wrote, so we can assert the right rows landed.
const conversationInserts: Array<Record<string, unknown>> = []
const messageInserts: Array<Record<string, unknown>> = []

// Toggles for the per-test scenario.
let existingConversation: Record<string, unknown> | null = null
let contactRow: Record<string, unknown> | null = null
// The caller's role, as `requireRole` reads it off the profile. Sending
// requires 'agent'; 'viewer' must be refused before anything reaches Meta.
let callerRole: string = 'admin'
// A conversation created during the request becomes retrievable by id —
// the shared send core re-loads the conversation (with its contact) from
// just the id, so the mock must model insert-then-select-by-id.
let createdConversation: Record<string, unknown> | null = null
// Multi-number scenario: when set, the workspace's numbers and the contact's
// conversations are listed (one conversation per contact and number).
let numberList: Record<string, unknown>[] | null = null
let conversationList: Record<string, unknown>[] | null = null

const CONTACT = {
  id: 'contact-1',
  account_id: 'acct-1',
  phone: '+15551234567',
}

// Chainable data-client mock. A fresh builder per `.from()` call tracks whether
// `.insert()` ran so the terminal resolves to the inserted row for creates
// and the canned select row otherwise.
function makeDbMock() {
  function builder(table: string) {
    let didInsert = false
    const filters: Record<string, unknown> = {}

    const selectResult = () => {
      if (table === 'whatsapp_config' && numberList) {
        const matching = numberList.filter((row) => Object.entries(filters).every(([field, value]) => row[field] === value))
        return { data: 'id' in filters ? matching[0] ?? null : matching, error: null }
      }
      if (table === 'conversations' && conversationList) {
        if ('id' in filters) {
          const row = [...conversationList, ...(createdConversation ? [createdConversation] : [])].find((c) => c.id === filters.id)
          return { data: row ? { ...row, contact: CONTACT } : null, error: null }
        }
        return { data: conversationList, error: null }
      }
      switch (table) {
        case 'profiles':
          return {
            data: { account_id: 'acct-1', account_role: callerRole },
            error: null,
          }
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme' }, error: null }
        case 'contacts':
          return { data: contactRow, error: null }
        case 'conversations':
          // Once created this request, a by-id reload returns it (with
          // its contact); otherwise fall back to the canned existing row.
          return { data: createdConversation ?? existingConversation, error: null }
        case 'whatsapp_config':
          return {
            data: {
              id: 'cfg-1',
              account_id: 'acct-1',
              phone_number_id: 'PNID-1',
              access_token: 'enc-token',
            },
            error: null,
          }
        case 'message_templates':
          return { data: null, error: null }
        default:
          return { data: null, error: null }
      }
    }

    const insertResult = () => {
      switch (table) {
        case 'conversations':
          return {
            data: {
              id: 'conv-new',
              account_id: 'acct-1',
              contact_id: 'contact-1',
              contact: CONTACT,
            },
            error: null,
          }
        case 'messages':
          return { data: { id: 'msg-1' }, error: null }
        default:
          return { data: null, error: null }
      }
    }

    const terminal = () =>
      Promise.resolve(didInsert ? insertResult() : selectResult())

    const b: Record<string, unknown> = {}
    const chain = () => b
    for (const m of ['select', 'in', 'order', 'limit', 'update', 'delete']) {
      b[m] = vi.fn(chain)
    }
    b.eq = vi.fn((field: string, value: unknown) => {
      filters[field] = value
      return b
    })
    b.insert = vi.fn((payload: Record<string, unknown>) => {
      didInsert = true
      if (table === 'conversations') {
        conversationInserts.push(payload)
        createdConversation = {
          id: 'conv-new',
          account_id: 'acct-1',
          contact_id: 'contact-1',
          // The single-number fixture's 'cfg-1' is not a UUID; only the
          // multi-number scenario reloads the conversation's number.
          ...(numberList ? { whatsapp_config_id: payload.whatsapp_config_id ?? null } : {}),
          contact: CONTACT,
        }
      }
      if (table === 'messages') messageInserts.push(payload)
      return b
    })
    b.single = vi.fn(terminal)
    b.maybeSingle = vi.fn(terminal)
    b.then = (resolve: (v: unknown) => unknown) =>
      resolve(didInsert ? insertResult() : selectResult())
    return b
  }

  return {
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: { id: 'user-1' } },
        error: null,
      })),
    },
    from: vi.fn((table: string) => builder(table)),
  }
}

let dbMock = makeDbMock()

vi.mock('@/lib/data/server', () => ({
  createClient: vi.fn(async () => dbMock),
}))

vi.mock('@/lib/flows/admin-client', () => ({
  databaseAdmin: () => ({
    from: () => {
      const b: Record<string, unknown> = {}
      const chain = () => b
      for (const m of ['update', 'eq', 'select']) b[m] = vi.fn(chain)
      b.then = (resolve: (v: unknown) => unknown) =>
        resolve({ data: null, error: null })
      return b
    },
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plaintext-token'),
  encrypt: vi.fn(() => 'enc-token'),
  isLegacyFormat: vi.fn(() => false),
}))

// Stage 5: the agent-reply pause runs in its own worker transaction (src/lib/inbox/automation-pause.ts).
vi.mock('@/lib/inbox/automation-pause', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/inbox/automation-pause')>()),
  pauseForAgentReplyNow: vi.fn(async () => {}),
}))

const { sendTemplateMessage } = vi.hoisted(() => ({
  sendTemplateMessage: vi.fn(async () => ({ messageId: 'wamid-1' })),
}))
vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => ({
  MetaApiError: (await importOriginal<typeof import('@/lib/whatsapp/meta-api')>()).MetaApiError,
  sendTemplateMessage,
  sendTextMessage: vi.fn(),
  sendMediaMessage: vi.fn(),
}))

// v3.1-d: the team limit; its own rules are in template-team-gate.test.ts.
const templateGate = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<'team' | 'deleting' | null>>(async () => null))
vi.mock('@/lib/whatsapp/template-team-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/template-team-gate')>()),
  templateSendRefusalFor: templateGate,
}))

import { MetaApiError } from '@/lib/whatsapp/meta-api'
import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function postContactTemplate(overrides: Record<string, unknown> = {}) {
  return POST(
    new Request('http://localhost/api/whatsapp/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contact_id: 'contact-1',
        message_type: 'template',
        template_name: 'order_update',
        template_language: 'en_US',
        template_message_params: { body: ['Acme', '#1234'] },
        template_params: ['Acme', '#1234'],
        ...overrides,
      }),
    }),
  )
}

// The tests together are more sends than one member may make in a minute.
beforeEach(__resetRateLimitForTests)

describe('POST /api/whatsapp/send — contact_id template path', () => {
  beforeEach(() => {
    conversationInserts.length = 0
    messageInserts.length = 0
    existingConversation = null
    createdConversation = null
    numberList = null
    conversationList = null
    contactRow = CONTACT
    callerRole = 'admin'
    dbMock = makeDbMock()
    sendTemplateMessage.mockClear()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('creates a conversation for a contact with none, then sends the template', async () => {
    const res = await postContactTemplate()
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.success).toBe(true)
    expect(json.whatsapp_message_id).toBe('wamid-1')

    // A conversation was created for this contact.
    expect(conversationInserts).toHaveLength(1)
    expect(conversationInserts[0]).toMatchObject({
      account_id: 'acct-1',
      contact_id: 'contact-1',
    })

    // The template was sent to the contact's number.
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
    const args = (sendTemplateMessage.mock.calls[0] as unknown[])[0] as Record<
      string,
      unknown
    >
    // Meta wants the bare E.164 digits — sanitizePhoneForMeta strips the '+'.
    expect(args.to).toBe('15551234567')
    expect(args.templateName).toBe('order_update')

    // The outbound message was persisted under the new conversation.
    expect(messageInserts).toHaveLength(1)
    expect(messageInserts[0]).toMatchObject({
      conversation_id: 'conv-new',
      content_type: 'template',
      template_name: 'order_update',
      sender_type: 'agent',
    })

    // The send goes on the contact's timeline: the template's name only.
    expect(logContactActivity).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'acct-1', userId: 'user-1' }),
      'contact-1',
      'template_sent',
      { template: 'order_update' },
    )
  })

  it.each([['team', 403, 'template_team_restricted'], ['deleting', 409, 'template_being_deleted']] as const)(
    'refuses a template the gate answers %s for, before a conversation is opened or anything is sent', async (refusal, status, code) => {
      templateGate.mockResolvedValueOnce(refusal)
      const res = await postContactTemplate()
      expect(res.status).toBe(status)
      const json = await res.json()
      expect(json.code).toBe(code)
      expect(json.error).not.toContain('templates.organise')
      expect(templateGate).toHaveBeenCalledWith(
        { accountId: 'acct-1', userId: 'user-1', role: 'admin' }, { name: 'order_update', language: 'en_US' })
      expect(sendTemplateMessage).not.toHaveBeenCalled()
      expect(conversationInserts).toHaveLength(0)
      expect(messageInserts).toHaveLength(0)
    })

  it('still answers 200 when the timeline row cannot be written', async () => {
    logContactActivity.mockRejectedValueOnce(new Error('db down'))
    const res = await postContactTemplate()
    expect(res.status).toBe(200)
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
  })

  it('writes no timeline row when the send is refused', async () => {
    contactRow = null
    await postContactTemplate()
    expect(logContactActivity).not.toHaveBeenCalled()
  })

  it('reuses an existing conversation instead of creating a duplicate', async () => {
    existingConversation = {
      id: 'conv-existing',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      contact: CONTACT,
    }

    const res = await postContactTemplate()
    expect(res.status).toBe(200)

    expect(conversationInserts).toHaveLength(0)
    expect(messageInserts[0]).toMatchObject({ conversation_id: 'conv-existing' })
  })

  it('404s when the contact is not in the caller account', async () => {
    contactRow = null

    const res = await postContactTemplate()
    const json = await res.json()

    expect(res.status).toBe(404)
    expect(json.error).toMatch(/contact not found/i)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
  })

  it('400s when neither conversation_id nor contact_id is provided', async () => {
    const res = await POST(
      new Request('http://localhost/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message_type: 'template', template_name: 'x' }),
      }),
    )
    expect(res.status).toBe(400)
  })
})

describe('POST /api/whatsapp/send — role enforcement', () => {
  beforeEach(() => {
    conversationInserts.length = 0
    messageInserts.length = 0
    existingConversation = {
      id: 'conv-existing',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      contact: CONTACT,
    }
    createdConversation = null
    numberList = null
    conversationList = null
    contactRow = CONTACT
    callerRole = 'admin'
    dbMock = makeDbMock()
    sendTemplateMessage.mockClear()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('refuses a viewer with 403 and never reaches Meta', async () => {
    // A viewer is read-only (`canSendMessages`). The route used to resolve
    // account_id straight off the profile with no role check: RLS blocked
    // the message INSERT, but the send core calls Meta first, so the
    // customer still received a real WhatsApp message that RLS could not
    // un-send. The gate has to come before any outbound call.
    callerRole = 'viewer'

    const res = await postContactTemplate()

    expect(res.status).toBe(403)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
    expect(messageInserts).toHaveLength(0)
  })

  it('allows an agent through', async () => {
    callerRole = 'agent'

    const res = await postContactTemplate()

    expect(res.status).toBe(200)
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
    // The replying agent claims the conversation as themselves.
    expect(claimOnAgentReply).toHaveBeenCalledWith({ accountId: 'acct-1', userId: 'user-1', role: 'agent' }, 'conv-existing')
    // The stored message names the member who wrote it, for agent analytics.
    expect(messageInserts).toEqual([expect.objectContaining({ sender_type: 'agent', sender_id: 'user-1' })])
  })

  it('still reports the send when claiming the conversation fails', async () => {
    callerRole = 'agent'
    claimOnAgentReply.mockRejectedValueOnce(new Error('db down'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await postContactTemplate()

    expect(res.status).toBe(200)
    expect(error).toHaveBeenCalledWith('[send] conversation claim failed')
    error.mockRestore()
  })

  it('answers our code on a refusal, and a Meta code only when Meta definitely refused (v1.3-l)', async () => {
    callerRole = 'agent'
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bad = await postContactTemplate({ template_name: undefined })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({ error: expect.any(String), code: 'bad_request' })

    sendTemplateMessage.mockRejectedValueOnce(new MetaApiError('refused', { code: 131042, httpStatus: 400, details: 'private detail' }))
    const refused = await postContactTemplate()
    expect(refused.status).toBe(502)
    expect(await refused.json()).toEqual({ error: 'Meta API error: refused', code: 'meta_error', meta_code: 131042 })

    sendTemplateMessage.mockRejectedValueOnce(new MetaApiError('broken', { code: 2, httpStatus: 503 }))
    const unclear = await postContactTemplate()
    expect(unclear.status).toBe(502)
    expect(await unclear.json()).toEqual({ error: 'Meta API error: broken', code: 'meta_error' })
    expect(messageInserts).toHaveLength(0)
    error.mockRestore()
  })

  it('asks for a link preview only for exactly true and only while INBOX_COMPOSER_TOOLS_ENABLED is on (A02)', async () => {
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api')
    existingConversation = { ...existingConversation, last_customer_message_at: new Date().toISOString() }
    vi.mocked(sendTextMessage).mockResolvedValue({ messageId: 'wamid.text' })
    const sent = async (extra: Record<string, unknown>) => {
      const res = await POST(new Request('http://localhost/api/whatsapp/send', { method: 'POST',
        body: JSON.stringify({ conversation_id: 'conv-existing', message_type: 'text', content_text: 'See https://example.com', ...extra }) }))
      expect(res.status).toBe(200)
      return vi.mocked(sendTextMessage).mock.lastCall![0]
    }
    vi.stubEnv('INBOX_COMPOSER_TOOLS_ENABLED', '')
    expect(await sent({ link_preview: true })).not.toHaveProperty('linkPreview')
    vi.stubEnv('INBOX_COMPOSER_TOOLS_ENABLED', 'true')
    for (const link_preview of [undefined, false, 'true', 1]) expect(await sent({ link_preview })).not.toHaveProperty('linkPreview')
    expect(await sent({ link_preview: true })).toMatchObject({ text: 'See https://example.com', linkPreview: true })
    vi.unstubAllEnvs()
  })

  it('refuses a file that left the media library before anything is opened or sent, only while the switch is on (S12)', async () => {
    callerRole = 'agent'
    const { MediaLibraryError } = await import('@/lib/inbox/media-library')
    const media_url = '/api/media/object?bucket=chat-media&key=account-acct-1%2Flibrary%2Fa.png'
    replyMedia.mockRejectedValue(new MediaLibraryError('Gone', 'media_unavailable', 409))
    try {
      expect((await postContactTemplate({ media_url })).status).toBe(200)
      expect(replyMedia).not.toHaveBeenCalled()
      sendTemplateMessage.mockClear()
      vi.stubEnv('QUICK_REPLY_MEDIA_ENABLED', 'true')
      const res = await postContactTemplate({ media_url })
      expect([res.status, await res.json()]).toEqual([409, { error: 'Gone', code: 'media_unavailable' }])
      expect(replyMedia).toHaveBeenCalledWith({ accountId: 'acct-1', userId: 'user-1', role: 'agent' }, media_url)
      expect(sendTemplateMessage).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
      replyMedia.mockReset()
    }
  })

  it('refuses a manual reply with 403 while a platform admin blocks manual replies, before anything is sent', async () => {
    callerRole = 'agent'
    manualBlock.block = 'blocked'
    try {
      const res = await postContactTemplate()
      expect(res.status).toBe(403)
      expect((await res.json()).code).toBe('workspace_manual_blocked')
      expect(sendTemplateMessage).not.toHaveBeenCalled()
      expect(conversationInserts).toHaveLength(0)
      expect(messageInserts).toHaveLength(0)
      expect(storeDemoReply).not.toHaveBeenCalled()
    } finally {
      manualBlock.block = null
    }
  })
})

describe('POST /api/whatsapp/send — demo workspace', () => {
  const CONVERSATION = '00000000-0000-4000-8000-0000000000c1'
  const REPLY_TO = '00000000-0000-4000-8000-0000000000d1'
  const post = (body: Record<string, unknown>) => POST(new Request('http://localhost/api/whatsapp/send', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))

  beforeEach(() => {
    callerRole = 'agent'
    manualBlock.block = 'demo'
    conversationInserts.length = 0
    messageInserts.length = 0
    dbMock = makeDbMock()
  })
  afterEach(() => {
    manualBlock.block = null
    vi.clearAllMocks()
  })

  it('stores a text reply as sent and answers like a real send, with no Meta call', async () => {
    const res = await post({ conversation_id: CONVERSATION, message_type: 'text', content_text: 'Hello there', reply_to_message_id: REPLY_TO })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, message_id: 'demo-msg-1', whatsapp_message_id: null })
    expect(storeDemoReply).toHaveBeenCalledWith({ accountId: 'acct-1', userId: 'user-1', role: 'agent' },
      { conversationId: CONVERSATION, text: 'Hello there', replyToMessageId: REPLY_TO })
    expect(sendTemplateMessage).not.toHaveBeenCalled()
    expect(messageInserts).toHaveLength(0)
    // No number, conversation or window lookup on the request's client.
    const tables = (dbMock.from as unknown as { mock: { calls: string[][] } }).mock.calls.map(([table]) => table)
    expect(tables.filter((table) => table !== 'accounts')).toEqual([])
  })

  it('answers 404 when the conversation is not a WhatsApp conversation of the workspace', async () => {
    storeDemoReply.mockResolvedValueOnce(null)
    const res = await post({ conversation_id: CONVERSATION, message_type: 'text', content_text: 'Hi' })
    expect(res.status).toBe(404)
  })

  it.each([
    ['a template', { conversation_id: CONVERSATION, message_type: 'template', template_name: 'order_update' }],
    ['an image', { conversation_id: CONVERSATION, message_type: 'image', media_url: 'https://example.com/a.png' }],
    ['a location', { conversation_id: CONVERSATION, message_type: 'location', location: { latitude: 1, longitude: 2 } }],
    ['a form', { conversation_id: CONVERSATION, message_type: 'form', form_id: REPLY_TO }],
    ['a contact_id template', { contact_id: 'contact-1', message_type: 'template', template_name: 'order_update' }],
    ['an empty text', { conversation_id: CONVERSATION, message_type: 'text', content_text: '   ' }],
    ['an over-long text', { conversation_id: CONVERSATION, message_type: 'text', content_text: 'x'.repeat(4097) }],
  ])('refuses %s with 403 demo_workspace and a truthful message, sending and storing nothing', async (_label, body) => {
    const res = await post(body)
    expect(res.status).toBe(403)
    const json = await res.json()
    expect(json).toMatchObject({ code: 'demo_workspace', error: 'This is a demo workspace, so this is not sent.' })
    expect(storeDemoReply).not.toHaveBeenCalled()
    expect(sendTemplateMessage).not.toHaveBeenCalled()
    expect(conversationInserts).toHaveLength(0)
    expect(messageInserts).toHaveLength(0)
  })

  it('never takes the demo path outside the demo workspace', async () => {
    manualBlock.block = null
    await postContactTemplate()
    expect(storeDemoReply).not.toHaveBeenCalled()
    expect(sendTemplateMessage).toHaveBeenCalled()
  })
})

describe('POST /api/whatsapp/send — contact_id with two numbers', () => {
  const NUMBER_A = '00000000-0000-4000-8000-00000000000a'
  const NUMBER_B = '00000000-0000-4000-8000-00000000000b'

  beforeEach(() => {
    conversationInserts.length = 0
    messageInserts.length = 0
    existingConversation = null
    createdConversation = null
    contactRow = CONTACT
    callerRole = 'admin'
    numberList = [
      { id: NUMBER_A, account_id: 'acct-1', phone_number_id: 'PNID-A', access_token: 'enc-a', is_default: true, created_at: '2026-01-01T00:00:00Z' },
      { id: NUMBER_B, account_id: 'acct-1', phone_number_id: 'PNID-B', access_token: 'enc-b', is_default: false, created_at: '2026-02-01T00:00:00Z' },
    ]
    conversationList = [
      { id: 'conv-a', account_id: 'acct-1', contact_id: 'contact-1', whatsapp_config_id: NUMBER_A },
      { id: 'conv-b', account_id: 'acct-1', contact_id: 'contact-1', whatsapp_config_id: NUMBER_B },
    ]
    dbMock = makeDbMock()
    sendTemplateMessage.mockClear()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it("uses the default number's conversation instead of failing on two", async () => {
    const res = await postContactTemplate()
    expect(res.status).toBe(200)
    expect(conversationInserts).toHaveLength(0)
    expect(messageInserts[0]).toMatchObject({ conversation_id: 'conv-a' })
    expect((sendTemplateMessage.mock.calls[0] as unknown[])[0]).toMatchObject({ phoneNumberId: 'PNID-A' })
  })

  it("uses the chosen number's conversation", async () => {
    const res = await postContactTemplate({ whatsapp_config_id: NUMBER_B })
    expect(res.status).toBe(200)
    expect(conversationInserts).toHaveLength(0)
    expect(messageInserts[0]).toMatchObject({ conversation_id: 'conv-b' })
    expect((sendTemplateMessage.mock.calls[0] as unknown[])[0]).toMatchObject({ phoneNumberId: 'PNID-B' })
  })

  it('opens a conversation on the chosen number when the contact has none there', async () => {
    conversationList = [conversationList![0]]
    const res = await postContactTemplate({ whatsapp_config_id: NUMBER_B })
    expect(res.status).toBe(200)
    expect(conversationInserts).toEqual([expect.objectContaining({ contact_id: 'contact-1', whatsapp_config_id: NUMBER_B })])
  })

  it('does not reuse an unnumbered conversation for a non-default number', async () => {
    conversationList = [{ id: 'conv-legacy', account_id: 'acct-1', contact_id: 'contact-1', whatsapp_config_id: null }]
    expect((await postContactTemplate({ whatsapp_config_id: NUMBER_B })).status).toBe(200)
    expect(conversationInserts).toHaveLength(1)
    conversationInserts.length = 0
    createdConversation = null
    expect((await postContactTemplate()).status).toBe(200)
    expect(conversationInserts).toHaveLength(0)
    expect(messageInserts.at(-1)).toMatchObject({ conversation_id: 'conv-legacy' })
  })

  it('refuses a number outside the workspace before anything is created or sent', async () => {
    const res = await postContactTemplate({ whatsapp_config_id: '00000000-0000-4000-8000-0000000000ff' })
    expect(res.status).toBe(404)
    expect(conversationInserts).toHaveLength(0)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
  })

  it('refuses a number outside the channels of a limited member before anything is created or sent', async () => {
    callerRole = 'agent'
    channelAccess.allowed = [NUMBER_A]
    try {
      const res = await postContactTemplate({ whatsapp_config_id: NUMBER_B })
      expect(res.status).toBe(404)
      expect(conversationInserts).toHaveLength(0)
      expect(sendTemplateMessage).not.toHaveBeenCalled()
      expect((await postContactTemplate({ whatsapp_config_id: NUMBER_A })).status).toBe(200)
    } finally {
      channelAccess.allowed = null
    }
  })

  it('refuses a disconnected number with 409 before anything is created or sent', async () => {
    numberList = numberList!.map((row) => row.id === NUMBER_B ? { ...row, status: 'disconnected', access_token: '' } : row)
    const res = await postContactTemplate({ whatsapp_config_id: NUMBER_B })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'whatsapp_number_disconnected', error: expect.any(String) })
    expect(conversationInserts).toHaveLength(0)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
  })

  it('never treats a disconnected number as the only one when reusing an unnumbered conversation', async () => {
    // A was disconnected (no longer default); B is the only connected number.
    numberList = [
      { ...numberList![0], is_default: false, status: 'disconnected', access_token: '' },
      { ...numberList![1], status: 'connected' },
    ]
    conversationList = [{ id: 'conv-legacy', account_id: 'acct-1', contact_id: 'contact-1', whatsapp_config_id: null }]
    expect((await postContactTemplate({ whatsapp_config_id: NUMBER_B })).status).toBe(200)
    expect(conversationInserts).toHaveLength(0)
    expect(messageInserts.at(-1)).toMatchObject({ conversation_id: 'conv-legacy' })
  })

  it('still counts a failed-registration number (status disconnected, token kept) as connected', async () => {
    numberList = [
      { ...numberList![0], is_default: false, status: 'disconnected' },
      { ...numberList![1], status: 'connected' },
    ]
    conversationList = [{ id: 'conv-legacy', account_id: 'acct-1', contact_id: 'contact-1', whatsapp_config_id: null }]
    expect((await postContactTemplate({ whatsapp_config_id: NUMBER_B })).status).toBe(200)
    expect(conversationInserts).toHaveLength(1)
  })

  it('asks for a number when there are several and no default', async () => {
    numberList = numberList!.map((row) => ({ ...row, is_default: false }))
    const res = await postContactTemplate()
    expect(res.status).toBe(400)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
  })
})


describe('POST /api/whatsapp/send: a Messenger chat (v2.3-f) never reaches WhatsApp', () => {
  // The same branches on a real database, with forms and forwards: src/lib/messenger/channel-fallback.integration.test.ts.
  const CONV = '44444444-4444-4444-8444-444444444444'
  beforeEach(() => {
    existingConversation = { id: CONV, account_id: 'acct-1', channel: 'messenger', contact: CONTACT }
    createdConversation = null
    numberList = null
    conversationList = null
    callerRole = 'agent'
    channelAccess.allowed = null
    dbMock = makeDbMock()
    messageInserts.length = 0
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.clearAllMocks()
  })

  const post = (body: Record<string, unknown>) => POST(new Request('http://localhost/api/whatsapp/send', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ conversation_id: CONV, ...body }),
  }))

  it.each([
    { message_type: 'text', content_text: 'Hello' },
    { message_type: 'image', media_url: 'https://example.com/a.png' },
    { message_type: 'template', template_name: 'order_update' },
    { message_type: 'ig_template', template_id: CONV },
  ])('is refused as before with the switch off: $message_type', async (body) => {
    vi.stubEnv('MESSENGER_ENABLED', '')
    const res = await post(body)
    // ig_template answers in the Instagram shape: the code is in `error`.
    const json = await res.json()
    expect([res.status, json.code ?? json.error]).toEqual([409, 'channel_not_supported'])
    expect(sendTemplateMessage).not.toHaveBeenCalled()
    expect(messageInserts).toHaveLength(0)
    expect(claimOnAgentReply).not.toHaveBeenCalled()
    expect(messengerSend).not.toHaveBeenCalled()
  })

  it('goes to the Messenger composer with the switch on, and the member takes the chat', async () => {
    vi.stubEnv('MESSENGER_ENABLED', 'true')
    messengerSend.mockResolvedValueOnce({ messageId: 'row-1', providerMessageId: 'm_1' })
    const res = await post({ message_type: 'text', content_text: 'Hello', channel: 'whatsapp', client_request_id: CONV })
    expect([res.status, await res.json()]).toEqual([200, { success: true, message_id: 'row-1', provider_message_id: 'm_1' }])
    expect(messengerSend).toHaveBeenCalledWith(expect.objectContaining({ conversationId: CONV, messageType: 'text', contentText: 'Hello', requestId: CONV,
      member: expect.objectContaining({ accountId: 'acct-1', role: 'agent' }) }))
    expect(claimOnAgentReply).toHaveBeenCalledTimes(1)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
  })

  it('answers a refusal with its code, the stored row and no words; an unseen chat as an unknown one', async () => {
    vi.stubEnv('MESSENGER_ENABLED', 'true')
    const { MessengerError } = await import('@/lib/messenger/errors')
    const answer = async (error: Error) => {
      messengerSend.mockRejectedValueOnce(error)
      const res = await post({ message_type: 'text', content_text: 'Hello' })
      return [res.status, await res.json()]
    }
    expect(await answer(new MessengerError('messenger_window_closed'))).toEqual([409, { error: 'messenger_window_closed' }])
    expect(await answer(new MessengerError('delivery_uncertain', 'row-2'))).toEqual([409, { error: 'delivery_uncertain', message_id: 'row-2' }])
    expect(await answer(new MessengerError('not_found'))).toEqual([404, { error: 'Conversation not found' }])
    expect(claimOnAgentReply).not.toHaveBeenCalled()
  })
})

describe('POST /api/whatsapp/send — website chat (v1.2-w3)', () => {
  const WEB_CONV = '33333333-3333-4333-8333-333333333333'
  const post = (body: Record<string, unknown>) => POST(new Request('http://localhost/api/whatsapp/send', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))

  beforeEach(async () => {
    existingConversation = { id: WEB_CONV, account_id: 'acct-1', channel: 'webchat', contact: CONTACT }
    createdConversation = null
    numberList = null
    conversationList = null
    callerRole = 'agent'
    channelAccess.allowed = null
    channelAccess.webchat = false
    dbMock = makeDbMock()
    messageInserts.length = 0
    webchatSend.fn = async () => ({ messageId: 'web-msg-1' })
    vi.stubEnv('WEBCHAT_ENABLED', 'true')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.clearAllMocks()
  })

  it('stores the reply through composer-send, claims the chat and never reaches Meta', async () => {
    const { sendWebchatFromComposer } = await import('@/lib/webchat/composer-send')
    const res = await post({ conversation_id: WEB_CONV, message_type: 'text', content_text: 'Hello there', channel: 'whatsapp' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, message_id: 'web-msg-1' })
    expect(sendWebchatFromComposer).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acct-1', userId: 'user-1', conversationId: WEB_CONV, messageType: 'text', contentText: 'Hello there',
    }))
    expect(claimOnAgentReply).toHaveBeenCalledWith({ accountId: 'acct-1', userId: 'user-1', role: 'agent' }, WEB_CONV)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
    expect(messageInserts).toHaveLength(0)
  })

  it.each(['webchat', 'instagram'])('never asks for the name customers see in a %s chat (A03 235)', async (channel) => {
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true')
    existingConversation = { ...existingConversation, channel }
    await post({ conversation_id: WEB_CONV, message_type: 'text', content_text: 'Hello there' })
    expect(getCustomerName).not.toHaveBeenCalled()
    if (channel === 'webchat') {
      const { sendWebchatFromComposer } = await import('@/lib/webchat/composer-send')
      expect(sendWebchatFromComposer).toHaveBeenCalledWith(expect.objectContaining({ contentText: 'Hello there' }))
    }
  })

  it('answers a member whose channels leave out website chat with the not-found 404', async () => {
    const { sendWebchatFromComposer } = await import('@/lib/webchat/composer-send')
    channelAccess.allowed = ['cfg-1']
    const res = await post({ conversation_id: WEB_CONV, message_type: 'text', content_text: 'Hi' })
    expect(res.status).toBe(404)
    expect(sendWebchatFromComposer).not.toHaveBeenCalled()
    channelAccess.webchat = true
    expect((await post({ conversation_id: WEB_CONV, message_type: 'text', content_text: 'Hi' })).status).toBe(200)
  })

  it('maps a refusal to its code and status with a translated message', async () => {
    const { WebchatSendError } = await import('@/lib/webchat/composer-send')
    for (const [code, status] of [['widget_off', 409], ['unsupported_media', 400], ['channel_not_supported', 409], ['not_found', 404]] as const) {
      webchatSend.fn = async () => { throw new (WebchatSendError as unknown as new (c: string, s: number) => Error)(code, status) }
      const res = await post({ conversation_id: WEB_CONV, message_type: 'text', content_text: 'Hi' })
      expect(res.status).toBe(status)
      const body = await res.json()
      expect(body.error).toBe(code)
      expect(typeof body.message).toBe('string')
      expect(body.message).not.toContain('webchat.')
    }
  })

  it('a viewer is refused before anything is stored', async () => {
    const { sendWebchatFromComposer } = await import('@/lib/webchat/composer-send')
    callerRole = 'viewer'
    expect((await post({ conversation_id: WEB_CONV, message_type: 'text', content_text: 'Hi' })).status).toBe(403)
    expect(sendWebchatFromComposer).not.toHaveBeenCalled()
  })

  it('switch off: the web chat branch is never taken', async () => {
    const { sendWebchatFromComposer } = await import('@/lib/webchat/composer-send')
    vi.stubEnv('WEBCHAT_ENABLED', '')
    await post({ conversation_id: WEB_CONV, message_type: 'text', content_text: 'Hi' })
    expect(sendWebchatFromComposer).not.toHaveBeenCalled()
  })
})
