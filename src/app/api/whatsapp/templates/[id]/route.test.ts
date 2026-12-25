vi.mock('@/lib/auth/session', () => ({ requireSession: async () => ({ userId: 'user-1', accountId: 'acct-1', role: callerRole, sessionId: 'session-1' }) }));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Regression coverage for GHSA-m4fx-g6pr-hrw8 (WACRM-002 / WACRM-003), the
// last surface named by GHSA-hxp9-37p2-rvxv.
//
// Both handlers reach Meta before they write anything locally, so the
// admin-only message_templates_update / _delete RLS policies were never the
// gate they looked like: a viewer or agent got the remote edit or delete
// through and only the local mirror bounced. Nothing un-edits a template on
// Meta, so the role has to be checked before the outbound call.
//
// `requireRole` is the real implementation here — only the profile row it
// reads is mocked — so these tests exercise the actual role comparison.
// ---------------------------------------------------------------------------

/** Role `requireRole` reads off the caller's profile row. */
let callerRole = 'admin'

const TEMPLATE = {
  id: '3f1c9d2e-4b5a-4c6d-8e7f-0a1b2c3d4e5f',
  name: 'order_update',
  status: 'APPROVED',
  meta_template_id: 'meta-1',
  language: 'en_US',
}

/** Set to model a workspace with several numbers (listed, not `.single()`). */
let numbers: Record<string, unknown>[] | null = null
let templateWaba: string | null = null
/** Extra columns on the stored template. */
let stored: Record<string, unknown> = {}

/** Local writes the route managed to land. */
const templateUpdates: Record<string, unknown>[] = []
let templateDeletes = 0

function makeDbMock() {
  function builder(table: string) {
    const result = () => {
      switch (table) {
        case 'profiles':
          return {
            data: { account_id: 'acct-1', account_role: callerRole },
            error: null,
          }
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme' }, error: null }
        case 'message_templates':
          return { data: { ...TEMPLATE, waba_id: templateWaba, ...stored }, error: null }
        case 'whatsapp_config':
          return {
            data: {
              id: 'cfg-1',
              account_id: 'acct-1',
              phone_number_id: 'PNID-1',
              waba_id: 'WABA-1',
              access_token: 'enc-token',
            },
            error: null,
          }
        default:
          return { data: null, error: null }
      }
    }

    const b: Record<string, unknown> = {}
    const chain = () => b
    for (const m of ['select', 'eq', 'in', 'order', 'limit']) b[m] = vi.fn(chain)
    b.update = vi.fn((patch: Record<string, unknown>) => {
      if (table === 'message_templates') templateUpdates.push(patch)
      return b
    })
    b.delete = vi.fn(() => {
      if (table === 'message_templates') templateDeletes += 1
      return b
    })
    b.single = vi.fn(async () => result())
    b.maybeSingle = vi.fn(async () => result())
    const filters: [string, unknown][] = []
    b.eq = vi.fn((field: string, value: unknown) => { filters.push([field, value]); return b })
    b.then = (resolve: (v: unknown) => unknown) => {
      if (table !== 'whatsapp_config' || !numbers) return resolve(result())
      const waba = filters.find(([field]) => field === 'waba_id')?.[1]
      return resolve({ data: numbers.filter((row) => waba === undefined || row.waba_id === waba), error: null })
    }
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

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plaintext-token'),
  encrypt: vi.fn(() => 'enc-token'),
  isLegacyFormat: vi.fn(() => false),
}))

const meta = vi.hoisted(() => ({
  editMessageTemplate: vi.fn(async () => ({})),
  deleteMessageTemplate: vi.fn(async () => ({})),
}))
vi.mock('@/lib/whatsapp/meta-api', () => meta)

vi.mock('@/lib/whatsapp/template-header-handle', () => ({
  ensureMediaHeaderHandle: vi.fn(async () => undefined),
  ensureCarouselCardHandles: vi.fn(async () => undefined),
}))

const history = vi.hoisted(() => ({ record: vi.fn<(...args: unknown[]) => Promise<number>>(async () => 1) }))
vi.mock('@/lib/whatsapp/template-events', () => ({
  recordTemplateEvents: history.record,
}))

const perms = vi.hoisted(() => ({ require: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined) }))
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: perms.require }))

import { PATCH, DELETE } from './route'
import { ForbiddenError } from '@/lib/auth/errors'

const params = Promise.resolve({ id: TEMPLATE.id })

function patchTemplate() {
  return PATCH(
    new Request('http://localhost/api/whatsapp/templates/' + TEMPLATE.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'order_update',
        category: 'Marketing',
        language: 'en_US',
        body_text: 'Rewritten by an unprivileged member',
      }),
    }),
    { params },
  )
}

beforeEach(() => {
  templateUpdates.length = 0
  templateDeletes = 0
  callerRole = 'admin'
  numbers = null
  templateWaba = null
  dbMock = makeDbMock()
  meta.editMessageTemplate.mockClear()
  meta.deleteMessageTemplate.mockClear()
  history.record.mockClear()
  perms.require.mockReset()
  perms.require.mockResolvedValue(undefined)
})

describe('template lifecycle role gate (GHSA-m4fx-g6pr-hrw8)', () => {
  for (const role of ['viewer', 'agent']) {
    it(`refuses PATCH for a ${role} before calling Meta`, async () => {
      callerRole = role
      const res = await patchTemplate()
      expect(res.status).toBe(403)
      expect(meta.editMessageTemplate).not.toHaveBeenCalled()
      expect(templateUpdates).toHaveLength(0)
      expect(history.record).not.toHaveBeenCalled()
    })

    it(`refuses DELETE for a ${role} before calling Meta`, async () => {
      callerRole = role
      const res = await DELETE(new Request('http://localhost/t'), { params })
      expect(res.status).toBe(403)
      expect(meta.deleteMessageTemplate).not.toHaveBeenCalled()
      expect(templateDeletes).toBe(0)
    })
  }

  it('still lets an admin edit and delete', async () => {
    const patched = await patchTemplate()
    expect(patched.status).toBe(200)
    expect(meta.editMessageTemplate).toHaveBeenCalledTimes(1)

    const deleted = await DELETE(new Request('http://localhost/t'), { params })
    expect(deleted.status).toBe(200)
    expect(meta.deleteMessageTemplate).toHaveBeenCalledTimes(1)
  })
})

describe("template edit needs the 'templates.submit' permission", () => {
  it('refuses an admin whose role has templates.submit turned off, before Meta or any write', async () => {
    perms.require.mockRejectedValue(new ForbiddenError('This feature is turned off for your role'))
    const res = await patchTemplate()
    expect(res.status).toBe(403)
    expect(perms.require).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'acct-1' }), 'templates.submit')
    expect(meta.editMessageTemplate).not.toHaveBeenCalled()
    expect(templateUpdates).toHaveLength(0)
    expect(history.record).not.toHaveBeenCalled()
  })

  it('checks the permission on an allowed edit', async () => {
    expect((await patchTemplate()).status).toBe(200)
    expect(perms.require).toHaveBeenCalledWith(expect.anything(), 'templates.submit')
  })
})

describe('template edit — kinds and status history', () => {
  function patchWith(body: Record<string, unknown>) {
    return PATCH(
      new Request('http://localhost/api/whatsapp/templates/' + TEMPLATE.id, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'order_update',
          category: 'Marketing',
          language: 'en_US',
          body_text: 'Your order shipped',
          ...body,
        }),
      }),
      { params },
    )
  }

  it('refuses a WhatsApp call button before Meta while its switch is off (left-a)', async () => {
    const buttons = [{ type: 'VOICE_CALL', text: 'Call now' }]
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true')
    try {
      expect((await patchWith({ buttons })).status).toBe(400)
      expect(meta.editMessageTemplate).not.toHaveBeenCalled()
      vi.stubEnv('WHATSAPP_CALL_HOURS_ENABLED', 'true')
      expect((await patchWith({ buttons })).status).toBe(200)
      expect(meta.editMessageTemplate).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('records one edit event as PENDING after Meta accepts the edit', async () => {
    const res = await patchWith({})
    expect(res.status).toBe(200)
    expect(history.record).toHaveBeenCalledTimes(1)
    expect(history.record).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'acct-1' }),
      [{ templateId: TEMPLATE.id, status: 'PENDING', source: 'edit' }],
    )
    expect(templateUpdates[0]).toMatchObject({
      status: 'PENDING',
      template_kind: 'standard',
      cards: null,
      auth_options: null,
      lto: null,
    })
  })

  it('refuses to change a template into another kind before calling Meta', async () => {
    const res = await patchWith({
      template_kind: 'limited_time_offer',
      lto: { text: 'Ends soon', has_expiration: false },
    })
    expect(res.status).toBe(400)
    expect(meta.editMessageTemplate).not.toHaveBeenCalled()
    expect(history.record).not.toHaveBeenCalled()
  })

  it('does not record an event when Meta rejects the edit', async () => {
    meta.editMessageTemplate.mockRejectedValueOnce(new Error('Meta said no'))
    const res = await patchWith({})
    expect(res.status).toBe(502)
    expect(history.record).not.toHaveBeenCalled()
  })
})

describe('template edit and delete — numbers in two WABAs', () => {
  beforeEach(() => {
    numbers = [
      { id: 'cfg-1', waba_id: 'WABA-1', access_token: 'token-1', is_default: true, created_at: '2026-01-01T00:00:00Z' },
      { id: 'cfg-2', waba_id: 'WABA-2', access_token: 'token-2', is_default: false, created_at: '2026-02-01T00:00:00Z' },
    ]
  })

  it("deletes with a number from the template's own WABA", async () => {
    templateWaba = 'WABA-2'
    const res = await DELETE(new Request('http://localhost/t'), { params })
    expect(res.status).toBe(200)
    expect(meta.deleteMessageTemplate).toHaveBeenCalledWith(expect.objectContaining({ wabaId: 'WABA-2' }))
  })

  it("edits with the template's WABA token, and a legacy template uses the default number", async () => {
    const { decrypt } = await import('@/lib/whatsapp/encryption')
    templateWaba = 'WABA-2'
    expect((await patchTemplate()).status).toBe(200)
    expect(decrypt).toHaveBeenLastCalledWith('token-2')
    templateWaba = null
    expect((await patchTemplate()).status).toBe(200)
    expect(decrypt).toHaveBeenLastCalledWith('token-1')
  })

  it('refuses when no connected number is in the template WABA', async () => {
    templateWaba = 'WABA-9'
    expect((await DELETE(new Request('http://localhost/t'), { params })).status).toBe(400)
    expect(meta.deleteMessageTemplate).not.toHaveBeenCalled()
  })
})

describe('delivery time limit on an edit (TEMPLATE_TTL_ENABLED)', () => {
  const edit = (body: Record<string, unknown>) => PATCH(
    new Request('http://localhost/api/whatsapp/templates/' + TEMPLATE.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'order_update', category: 'Utility', language: 'en_US', body_text: 'Your order is ready.', ...body }),
    }),
    { params },
  )
  const AUTH = { category: 'Authentication', template_kind: 'authentication', body_text: '', auth_options: { otp_type: 'COPY_CODE' } }
  const sent = () => (meta.editMessageTemplate.mock.calls as unknown as [{ messageSendTtlSeconds?: number }][])[0][0].messageSendTtlSeconds
  beforeEach(() => { vi.stubEnv('TEMPLATE_TTL_ENABLED', 'true'); stored = { category: 'Utility', message_send_ttl_seconds: null } })
  afterEach(() => { vi.unstubAllEnvs(); stored = {} })

  it('sends and stores a new limit', async () => {
    expect((await edit({ message_send_ttl_seconds: 300 })).status).toBe(200)
    expect(sent()).toBe(300)
    expect(templateUpdates[0].message_send_ttl_seconds).toBe(300)
  })

  it('sends the default explicitly when a stored limit is cleared', async () => {
    stored = { category: 'Utility', message_send_ttl_seconds: 300 }
    await edit({ message_send_ttl_seconds: null })
    expect(sent()).toBe(-1)
    expect(templateUpdates[0].message_send_ttl_seconds).toBe(-1)
  })

  it('does the same for an authentication template, with its own default', async () => {
    stored = { category: 'Authentication', template_kind: 'authentication', message_send_ttl_seconds: 60 }
    await edit({ ...AUTH, message_send_ttl_seconds: null })
    expect(sent()).toBe(600)
    expect(templateUpdates[0].message_send_ttl_seconds).toBe(600)
  })

  it('leaves a stored limit alone when the body does not name it, or the template is marketing', async () => {
    stored = { category: 'Utility', message_send_ttl_seconds: 300 }
    await edit({})
    stored = { category: 'Marketing', message_send_ttl_seconds: 86_400 }
    await edit({ category: 'Marketing', message_send_ttl_seconds: null })
    expect(meta.editMessageTemplate).toHaveBeenCalledTimes(2)
    for (const [args] of meta.editMessageTemplate.mock.calls as unknown as [{ messageSendTtlSeconds?: number }][]) expect(args.messageSendTtlSeconds).toBeUndefined()
    for (const update of templateUpdates) expect(update).not.toHaveProperty('message_send_ttl_seconds')
  })

  it.each([
    [{ category: 'Utility', message_send_ttl_seconds: 300 }, {}],
    // Read back from Meta, outside what the app offers for the category.
    [{ category: 'Utility', message_send_ttl_seconds: 2_592_000 }, {}],
    [{ category: 'Utility', message_send_ttl_seconds: null }, {}],
    [{ category: 'Marketing', message_send_ttl_seconds: 86_400 }, { category: 'Marketing' }],
  ])('neither checks, sends nor writes an unchanged limit: %j', async (row, body) => {
    stored = row
    expect((await edit({ ...body, message_send_ttl_seconds: row.message_send_ttl_seconds })).status).toBe(200)
    expect(sent()).toBeUndefined()
    expect(templateUpdates[0]).not.toHaveProperty('message_send_ttl_seconds')
  })

  it('refuses a limit out of range, or on a template that is marketing at Meta, before Meta', async () => {
    expect((await edit({ message_send_ttl_seconds: 43_201 })).status).toBe(400)
    stored = { category: 'Marketing', message_send_ttl_seconds: null }
    expect((await edit({ message_send_ttl_seconds: 300 })).status).toBe(400)
    expect(meta.editMessageTemplate).not.toHaveBeenCalled()
    expect(templateUpdates).toHaveLength(0)
  })

  it('ignores it with the switch off', async () => {
    vi.stubEnv('TEMPLATE_TTL_ENABLED', '')
    stored = { category: 'Utility', message_send_ttl_seconds: 300 }
    expect((await edit({ message_send_ttl_seconds: 'x' })).status).toBe(200)
    expect(sent()).toBeUndefined()
    expect(templateUpdates[0]).not.toHaveProperty('message_send_ttl_seconds')
  })
})

describe('one-tap login codes (v3.1-d)', () => {
  beforeEach(() => {
    callerRole = 'admin'
    stored = { template_kind: 'authentication', category: 'Authentication', auth_options: { otp_type: 'COPY_CODE' } }
    dbMock = makeDbMock()
    meta.editMessageTemplate.mockClear()
  })
  afterEach(() => { vi.unstubAllEnvs(); stored = {} })
  const patchOneTap = () => PATCH(
    new Request('http://localhost/api/whatsapp/templates/' + TEMPLATE.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'order_update', category: 'Authentication', language: 'en_US', body_text: '', template_kind: 'authentication',
        auth_options: { otp_type: 'ONE_TAP', supported_apps: [{ package_name: 'com.example.app', signature_hash: 'K8a/AINcGX7' }] },
      }),
    }),
    { params },
  )

  it('are refused before Meta while the switch is off, and edited while it is on', async () => {
    vi.stubEnv('TEMPLATE_ONE_TAP_ENABLED', '')
    expect((await patchOneTap()).status).toBe(400)
    expect(meta.editMessageTemplate).not.toHaveBeenCalled()
    vi.stubEnv('TEMPLATE_ONE_TAP_ENABLED', 'true')
    expect((await patchOneTap()).status).toBe(200)
    expect(meta.editMessageTemplate).toHaveBeenCalledTimes(1)
  })
})
