import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  getCurrentAccount: vi.fn(),
  checkRateLimit: vi.fn(),
  validateAiCredentials: vi.fn(),
  existing: null as Record<string, unknown> | null,
  stored: null as Record<string, unknown> | null,
  updated: null as Record<string, unknown> | null,
  platformEmbeddings: vi.fn(),
  phoneAppRows: [] as unknown[],
  withTenant: vi.fn(),
  clearKeyFailures: vi.fn(async () => {}),
  readKeyAlert: vi.fn<(tx: unknown, accountId: string) => Promise<{ code: string; since: string } | null>>(async () => null),
  managed: { available: true, provider: 'anthropic', planCredits: 300, includesAi: true } as Record<string, unknown>,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  getCurrentAccount: mocks.getCurrentAccount,
  toErrorResponse: (error: Error) => new Response(error.message, { status: 500 }),
}))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimitResponse: () => new Response(null, { status: 429 }),
  RATE_LIMITS: { adminAction: {} },
}))
vi.mock('@/lib/ai/validate', () => ({ validateAiCredentials: mocks.validateAiCredentials }))
vi.mock('@/lib/ai/embedding-runtime', () => ({ platformEmbeddingRuntime: mocks.platformEmbeddings }))
vi.mock('@/lib/ai/runtime', () => ({ managedAiSummary: async () => mocks.managed }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: mocks.withTenant }))
vi.mock('@/lib/ai/workspace-key-alert', () => ({ clearWorkspaceKeyFailures: mocks.clearKeyFailures, readWorkspaceKeyAlert: mocks.readKeyAlert }))

import { DELETE, GET, POST } from './route'
import { encrypt } from '@/lib/whatsapp/encryption'

beforeEach(() => {
  const db = {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mocks.existing, error: null }) }) }),
      insert: async (row: Record<string, unknown>) => {
        mocks.stored = row
        return { error: null }
      },
      update: (row: Record<string, unknown>) => {
        mocks.updated = row
        return { eq: async () => ({ error: null }) }
      },
    }),
  }
  mocks.requireRole.mockResolvedValue({ db, accountId: 'account-1', userId: 'admin-1' })
  mocks.getCurrentAccount.mockResolvedValue({ db, accountId: 'account-1' })
  mocks.checkRateLimit.mockReturnValue({ success: true })
  mocks.validateAiCredentials.mockResolvedValue(undefined)
  mocks.existing = null
  mocks.stored = null
  mocks.updated = null
  mocks.platformEmbeddings.mockResolvedValue(null)
  mocks.phoneAppRows = []
  mocks.withTenant.mockImplementation(async (_ctx: unknown, op: (tx: unknown) => unknown) => op({ $queryRaw: async () => mocks.phoneAppRows }))
  vi.stubEnv('GEMINI_API_KEY', 'server-only-test-key')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe('Gemini settings', () => {
  it('validates with the server key and saves no key in the account row', async () => {
    const response = await POST(new Request('https://crm.test/api/ai/config', {
      method: 'POST',
      body: JSON.stringify({ provider: 'gemini', model: 'gemini-3.8-flash', is_active: true }),
    }))
    expect(response.status).toBe(200)
    expect(mocks.validateAiCredentials).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'gemini', apiKey: 'server-only-test-key',
    }))
    expect(mocks.stored).toMatchObject({ provider: 'gemini', api_key: null })
    expect(JSON.stringify(mocks.stored)).not.toContain('server-only-test-key')
  })

  it('rejects a browser-submitted Gemini key', async () => {
    const response = await POST(new Request('https://crm.test/api/ai/config', {
      method: 'POST',
      body: JSON.stringify({ provider: 'gemini', model: 'gemini-3.8-flash', api_key: 'unsafe-browser-key' }),
    }))
    expect(response.status).toBe(400)
    expect(mocks.validateAiCredentials).not.toHaveBeenCalled()
  })

  it('names no server variable when the server key is missing', async () => {
    vi.stubEnv('GEMINI_API_KEY', '')
    const response = await POST(new Request('https://crm.test/api/ai/config', {
      method: 'POST',
      body: JSON.stringify({ provider: 'gemini', model: 'gemini-3.8-flash' }),
    }))
    expect(response.status).toBe(400)
    const { error } = await response.json()
    expect(error).toBeTruthy()
    expect(error).not.toContain('GEMINI_API_KEY')
  })

  it('reports key availability without returning the server key', async () => {
    mocks.existing = {
      provider: 'gemini', model: 'gemini-3.8-flash', api_key: null,
      embeddings_api_key: null, is_active: true,
    }
    const response = await GET()
    const body = await response.json()
    expect(body.has_key).toBe(true)
    expect(body.api_key).toBeUndefined()
    expect(JSON.stringify(body)).not.toContain('server-only-test-key')
  })
})

it('asks a custom role, and no plain admin, for the AI settings feature before either write', async () => {
  const post = () => POST(new Request('https://crm.test/api/ai/config', { method: 'POST', body: JSON.stringify({ key_mode: 'managed' }) }))
  const remove = vi.fn(async () => ({ error: null }))
  const { db } = await mocks.requireRole()
  const as = (extra: object) => mocks.requireRole.mockResolvedValue({
    db: { from: () => ({ ...db.from(), delete: () => ({ eq: remove }) }) }, accountId: 'account-1', userId: 'admin-1', role: 'admin', ...extra,
  })
  // The feature is taken away: a plain admin is not asked, as before; a custom role is refused and nothing is written.
  const blocked = vi.fn(async () => [{ n: 1 }])
  mocks.withTenant.mockImplementation(async (_ctx: unknown, op: (tx: unknown) => unknown) => op({ $queryRaw: blocked }))
  as({ customRole: { id: 'r', name: 'Desk', baseRole: 'admin', access: { ai: 'admin' }, restricted: ['ai.settings'] } })
  for (const response of [await post(), await DELETE()]) expect(await response.text()).toBe('This feature is turned off for your role')
  expect(blocked).toHaveBeenCalledTimes(2)
  expect(mocks.stored).toBeNull()
  expect(remove).not.toHaveBeenCalled()

  blocked.mockResolvedValue([{ n: 0 }])
  expect((await post()).status).toBe(200)
  expect((await DELETE()).status).toBe(200)

  blocked.mockClear().mockResolvedValue([{ n: 1 }])
  as({})
  expect((await DELETE()).status).toBe(200)
  expect(blocked).not.toHaveBeenCalled()
  expect((await post()).status).toBe(200)
  expect(remove).toHaveBeenCalledTimes(2)
})

it('requires a fresh key when changing a compatible provider endpoint', async () => {
  mocks.existing = { id: 'config-1', provider: 'openai_compatible', model: 'old-model', base_url: 'https://example.com/v1', api_key: encrypt('stored-other-provider-key') }
  const response = await POST(new Request('https://crm.test/api/ai/config', { method: 'POST', body: JSON.stringify({ provider: 'openai_compatible', model: 'openrouter/free', base_url: 'https://openrouter.ai/api/v1' }) }))
  expect(response.status).toBe(400)
  expect((await response.json()).code).toBe('reenter_key')
  expect(mocks.validateAiCredentials).not.toHaveBeenCalled()
})

it('encrypts an OpenRouter key without exposing it in settings responses', async () => {
  const response = await POST(new Request('https://crm.test/api/ai/config', { method: 'POST', body: JSON.stringify({ provider: 'openai_compatible', model: 'openrouter/free', base_url: 'https://openrouter.ai/api/v1', api_key: 'test-openrouter-key' }) }))
  expect(response.status).toBe(200)
  expect(mocks.stored?.api_key).toBeTruthy()
  expect(JSON.stringify(mocks.stored)).not.toContain('test-openrouter-key')
  mocks.existing = mocks.stored
  expect(JSON.stringify(await (await GET()).json())).not.toContain('test-openrouter-key')
})

describe('deployment kill switch (phase 13)', () => {
  it('refuses to verify or save a key while AI_ENABLED=false, before any probe', async () => {
    vi.stubEnv('AI_ENABLED', 'false')
    const response = await POST(new Request('https://crm.test/api/ai/config', { method: 'POST', body: JSON.stringify({ provider: 'openai', model: 'gpt-x', api_key: 'sk-new' }) }))
    expect(response.status).toBe(503)
    expect((await response.json()).code).toBe('ai_disabled')
    expect(mocks.validateAiCredentials).not.toHaveBeenCalled()
    expect(mocks.stored).toBeNull()
  })

  it('still lets an admin save a change that needs no verification (turning AI off)', async () => {
    vi.stubEnv('AI_ENABLED', 'false')
    mocks.existing = { id: 'config-1', provider: 'openai', model: 'gpt-x', base_url: null, api_key: encrypt('stored-key') }
    const update = vi.fn(() => ({ eq: async () => ({ error: null }) }))
    const db = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mocks.existing, error: null }) }) }), update }) }
    mocks.requireRole.mockResolvedValue({ db, accountId: 'account-1', userId: 'admin-1' })
    const response = await POST(new Request('https://crm.test/api/ai/config', { method: 'POST', body: JSON.stringify({ provider: 'openai', model: 'gpt-x', is_active: false }) }))
    expect(response.status).toBe(200)
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ is_active: false }))
    expect(mocks.validateAiCredentials).not.toHaveBeenCalled()
  })
})

describe('the Instagram auto-reply switch (Stage 2)', () => {
  const existingDb = () => {
    mocks.existing = { id: 'config-1', provider: 'openai', model: 'gpt-x', base_url: null, api_key: encrypt('stored-key') }
    const update = vi.fn<(row: Record<string, unknown>) => { eq: () => Promise<{ error: null }> }>(() => ({ eq: async () => ({ error: null }) }))
    const db = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mocks.existing, error: null }) }) }), update }) }
    mocks.requireRole.mockResolvedValue({ db, accountId: 'account-1', userId: 'admin-1' })
    return update
  }
  const post = (body: Record<string, unknown>) => POST(new Request('https://crm.test/api/ai/config', {
    method: 'POST', body: JSON.stringify({ provider: 'openai', model: 'gpt-x', ...body }),
  }))

  it('saves the Instagram switch apart from the WhatsApp one', async () => {
    const update = existingDb()
    expect((await post({ auto_reply_enabled: false, instagram_auto_reply_enabled: true })).status).toBe(200)
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ auto_reply_enabled: false, instagram_auto_reply_enabled: true }))
  })

  it('leaves it unchanged when an older client does not send it', async () => {
    const update = existingDb()
    expect((await post({ auto_reply_enabled: true })).status).toBe(200)
    expect(update.mock.calls[0][0]).not.toHaveProperty('instagram_auto_reply_enabled')
  })

  it('refuses a value that is not a boolean, writing nothing', async () => {
    const update = existingDb()
    expect((await post({ instagram_auto_reply_enabled: 'yes' })).status).toBe(400)
    expect(update).not.toHaveBeenCalled()
  })

  it('never writes the Messenger switch: it has its own audited way in (v2.3-g)', async () => {
    const update = existingDb()
    expect((await post({ auto_reply_enabled: true, messenger_auto_reply_enabled: true })).status).toBe(200)
    expect(update.mock.calls[0][0]).not.toHaveProperty('messenger_auto_reply_enabled')
  })

  it('returns the switch to members reading the config, never the key', async () => {
    mocks.existing = { provider: 'openai', model: 'gpt-x', api_key: 'enc', embeddings_api_key: null, is_active: true,
      auto_reply_enabled: false, instagram_auto_reply_enabled: true }
    const body = await (await GET()).json()
    expect(body).toMatchObject({ auto_reply_enabled: false, instagram_auto_reply_enabled: true })
    expect(body.api_key).toBeUndefined()
  })

  it('stays admin-only: a refused role writes nothing', async () => {
    const update = existingDb()
    mocks.requireRole.mockRejectedValueOnce(new Error('Forbidden'))
    expect((await post({ instagram_auto_reply_enabled: true })).status).toBe(500)
    expect(mocks.requireRole).toHaveBeenCalledWith('admin')
    expect(update).not.toHaveBeenCalled()
  })
})

describe('saved provider keys stay on the server', () => {
  it('answers GET with has_key only, never the stored key or its ciphertext', async () => {
    const cipher = encrypt('sk-ant-saved-secret')
    mocks.existing = {
      provider: 'anthropic', model: 'claude-haiku-5-5', api_key: cipher,
      embeddings_api_key: encrypt('sk-embeddings-secret'), is_active: true,
    }
    const response = await GET()
    const text = await response.text()
    const body = JSON.parse(text)
    expect(body).toMatchObject({ configured: true, provider: 'anthropic', model: 'claude-haiku-5-5', has_key: true, semantic_search: true })
    expect(body.has_embeddings_key).toBeUndefined()
    expect(body.api_key).toBeUndefined()
    expect(body.embeddings_api_key).toBeUndefined()
    for (const secret of ['sk-ant-saved-secret', 'sk-embeddings-secret', cipher]) expect(text).not.toContain(secret)
  })

  it('answers a save with success only, and stores the typed key encrypted', async () => {
    const response = await POST(new Request('https://crm.test/api/ai/config', {
      method: 'POST',
      body: JSON.stringify({ provider: 'openai', model: 'gpt-5.4-mini', api_key: 'sk-typed-secret' }),
    }))
    expect(response.status).toBe(200)
    expect(await response.text()).not.toContain('sk-typed-secret')
    expect(JSON.stringify(mocks.stored)).not.toContain('sk-typed-secret')
    expect(mocks.stored?.api_key).toEqual(expect.any(String))
  })
})

describe('workspace embeddings key (managed AI PR 4: the platform key is used instead)', () => {
  it('ignores a new embeddings key: nothing is stored and no provider is called', async () => {
    const response = await POST(new Request('https://crm.test/api/ai/config', {
      method: 'POST',
      body: JSON.stringify({ provider: 'openai', model: 'gpt-5.4-mini', api_key: 'sk-typed-secret', embeddings_api_key: 'sk-embed-new' }),
    }))
    expect(response.status).toBe(200)
    expect(mocks.stored).not.toHaveProperty('embeddings_api_key')
    expect(JSON.stringify(mocks.stored)).not.toContain('sk-embed-new')
    expect(mocks.validateAiCredentials).toHaveBeenCalledTimes(1)
  })

  it('keeps a key stored before (no clearing in this release): an explicit null is ignored', async () => {
    mocks.existing = { id: 'c1', provider: 'openai', model: 'gpt-x', base_url: null, api_key: encrypt('sk-chat'), embeddings_api_key: encrypt('sk-old') }
    const response = await POST(new Request('https://crm.test/api/ai/config', {
      method: 'POST',
      body: JSON.stringify({ provider: 'openai', model: 'gpt-x', embeddings_api_key: null, is_active: true }),
    }))
    expect(response.status).toBe(200)
    expect(mocks.updated).not.toBeNull()
    expect(mocks.updated).not.toHaveProperty('embeddings_api_key')
  })

  it('reports semantic search from the platform key, without any workspace key', async () => {
    mocks.platformEmbeddings.mockResolvedValue({ provider: 'openai', apiKey: 'sk-platform-secret', model: 'm', baseUrl: null, previousApiKey: null, keySource: 'platform' })
    const response = await GET()
    const text = await response.text()
    expect(JSON.parse(text)).toMatchObject({ configured: false, semantic_search: true })
    expect(text).not.toContain('sk-platform-secret')
  })
})

describe('Bodhinox AI (key_mode, managed AI PR 5)', () => {
  const post = (body: Record<string, unknown>) => POST(new Request('https://crm.test/api/ai/config', { method: 'POST', body: JSON.stringify(body) }))

  it('a first save without a key turns on Bodhinox AI: no provider call, no key stored', async () => {
    const response = await post({ is_active: true, auto_reply_enabled: true })
    expect(response.status).toBe(200)
    expect(mocks.validateAiCredentials).not.toHaveBeenCalled()
    expect(mocks.stored).toMatchObject({ account_id: 'account-1', key_mode: 'managed', api_key: null, is_active: true, auto_reply_enabled: true })
  })

  it('a first save with a key (an older client) stays on the own key', async () => {
    expect((await post({ provider: 'openai', model: 'gpt-x', api_key: 'sk-own' })).status).toBe(200)
    expect(mocks.stored).toMatchObject({ key_mode: 'own', provider: 'openai' })
  })

  it("switching an own-key workspace to Bodhinox AI keeps its stored key and provider for switching back", async () => {
    mocks.existing = { id: 'c1', provider: 'openai', model: 'gpt-x', base_url: null, api_key: encrypt('sk-stored'), key_mode: 'own' }
    expect((await post({ key_mode: 'managed', is_active: true })).status).toBe(200)
    expect(mocks.updated).toMatchObject({ key_mode: 'managed', is_active: true })
    expect(mocks.updated).not.toHaveProperty('api_key')
    expect(mocks.updated).not.toHaveProperty('provider')
  })

  it('a save without key_mode keeps the saved mode (the setup wizard resends the stored settings)', async () => {
    mocks.existing = { id: 'c1', provider: 'anthropic', model: 'claude-haiku-5-5', base_url: null, api_key: null, key_mode: 'managed' }
    expect((await post({ provider: 'anthropic', model: 'claude-haiku-5-5', is_active: true, auto_reply_enabled: true })).status).toBe(200)
    expect(mocks.updated).toMatchObject({ key_mode: 'managed', auto_reply_enabled: true })
    expect(mocks.validateAiCredentials).not.toHaveBeenCalled()
  })

  it('switching back to own needs a key (none stored) and verifies it', async () => {
    mocks.existing = { id: 'c1', provider: 'anthropic', model: 'claude-haiku-5-5', base_url: null, api_key: null, key_mode: 'managed' }
    expect((await post({ key_mode: 'own', provider: 'openai', model: 'gpt-x' })).status).toBe(400)
    expect((await post({ key_mode: 'own', provider: 'openai', model: 'gpt-x', api_key: 'sk-new' })).status).toBe(200)
    expect(mocks.validateAiCredentials).toHaveBeenCalledTimes(1)
    expect(mocks.updated).toMatchObject({ key_mode: 'own', provider: 'openai' })
  })

  it('refuses an unknown key_mode', async () => {
    expect((await post({ key_mode: 'platform', is_active: true })).status).toBe(400)
    expect(mocks.stored).toBeNull()
  })

  it('GET reports the mode, availability, provider name and plan credits, never a key', async () => {
    mocks.existing = { provider: 'anthropic', model: 'claude-haiku-5-5', api_key: null, embeddings_api_key: null, is_active: true, key_mode: 'managed' }
    const body = await (await GET()).json()
    expect(body).toMatchObject({ configured: true, key_mode: 'managed', managed: { available: true, provider: 'anthropic', plan_credits: 300 } })
    mocks.existing = null
    expect(await (await GET()).json()).toMatchObject({ configured: false, key_mode: null, managed: { available: true } })
  })
})

describe('own key alert (v1.3-c)', () => {
  const alert = { code: 'invalid_key', since: '2027-02-15T10:00:00.000Z' }
  const own = (over: Record<string, unknown> = {}) => ({ id: 'c1', provider: 'openai', model: 'gpt-x', base_url: null, api_key: encrypt('sk-stored'), embeddings_api_key: null, key_mode: 'own', ...over })
  const read = async (role: string) => {
    mocks.getCurrentAccount.mockResolvedValue({ db: { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mocks.existing, error: null }) }) }) }) },
      accountId: 'account-1', userId: 'user-1', role })
    return (await (await GET()).json()).key_alert
  }
  const post = (body: Record<string, unknown>) => POST(new Request('https://crm.test/api/ai/config', { method: 'POST', body: JSON.stringify(body) }))
  beforeEach(() => { mocks.readKeyAlert.mockResolvedValue(alert) })
  afterEach(() => { mocks.readKeyAlert.mockResolvedValue(null) })

  it('is returned to owners and admins only, read as the member', async () => {
    mocks.existing = own()
    expect(await read('agent')).toBeNull()
    expect(await read('viewer')).toBeNull()
    expect(mocks.readKeyAlert).not.toHaveBeenCalled()
    expect(await read('owner')).toEqual(alert)
    expect(await read('admin')).toEqual(alert)
    expect(mocks.withTenant).toHaveBeenLastCalledWith({ accountId: 'account-1', userId: 'user-1', role: 'admin' }, expect.any(Function))
  })

  it('is null on Bodhinox AI, on Gemini, and when the read fails', async () => {
    mocks.existing = own({ key_mode: 'managed' })
    expect(await read('admin')).toBeNull()
    mocks.existing = own({ provider: 'gemini' })
    expect(await read('admin')).toBeNull()
    mocks.existing = own()
    mocks.readKeyAlert.mockRejectedValue(new Error('db down'))
    expect(await read('admin')).toBeNull()
  })

  it('is cleared by verified new credentials or a switch to Bodhinox AI, not by another save', async () => {
    mocks.existing = own()
    expect((await post({ key_mode: 'own', provider: 'openai', model: 'gpt-x', is_active: true })).status).toBe(200)
    expect(mocks.clearKeyFailures).not.toHaveBeenCalled()
    mocks.validateAiCredentials.mockRejectedValueOnce(new Error('refused'))
    expect((await post({ key_mode: 'own', provider: 'openai', model: 'gpt-x', api_key: 'sk-bad' })).status).toBe(400)
    expect(mocks.clearKeyFailures).not.toHaveBeenCalled()
    expect((await post({ key_mode: 'own', provider: 'openai', model: 'gpt-x', api_key: 'sk-new' })).status).toBe(200)
    expect(mocks.clearKeyFailures).toHaveBeenCalledTimes(1)
    expect((await post({ key_mode: 'managed' })).status).toBe(200)
    expect(mocks.clearKeyFailures).toHaveBeenCalledTimes(2)
    expect(mocks.clearKeyFailures).toHaveBeenLastCalledWith('account-1')
  })
})

describe('pause after a reply from the phone app (v1.1-c)', () => {
  const existingDb = () => {
    mocks.existing = { id: 'config-1', provider: 'openai', model: 'gpt-x', base_url: null, api_key: encrypt('stored-key'), key_mode: 'own' }
    const update = vi.fn<(row: Record<string, unknown>) => { eq: () => Promise<{ error: null }> }>(() => ({ eq: async () => ({ error: null }) }))
    const db = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mocks.existing, error: null }) }) }), update }) }
    mocks.requireRole.mockResolvedValue({ db, accountId: 'account-1', userId: 'admin-1' })
    return update
  }
  const post = (body: Record<string, unknown>) => POST(new Request('https://crm.test/api/ai/config', {
    method: 'POST', body: JSON.stringify({ provider: 'openai', model: 'gpt-x', ...body }),
  }))

  it('returns the pause length and whether the workspace has a phone-app number, read as the member', async () => {
    mocks.getCurrentAccount.mockResolvedValue({ db: { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mocks.existing, error: null }) }) }) }) },
      accountId: 'account-1', userId: 'agent-1', role: 'agent' })
    mocks.existing = { provider: 'openai', model: 'gpt-x', api_key: 'enc', embeddings_api_key: null, phone_app_pause_minutes: 90 }
    mocks.phoneAppRows = [{ '?column?': 1 }]
    const body = await (await GET()).json()
    expect(body).toMatchObject({ phone_app_pause_minutes: 90, phone_app_numbers: true })
    expect(mocks.withTenant).toHaveBeenCalledWith({ accountId: 'account-1', userId: 'agent-1', role: 'agent' }, expect.any(Function))

    mocks.existing = null
    mocks.phoneAppRows = []
    expect(await (await GET()).json()).toMatchObject({ configured: false, phone_app_numbers: false })
  })

  it('answers phone_app_numbers false when the lookup fails', async () => {
    mocks.withTenant.mockRejectedValueOnce(new Error('db down'))
    expect((await (await GET()).json()).phone_app_numbers).toBe(false)
  })

  it('leaves it unchanged when an older client does not send it', async () => {
    const update = existingDb()
    expect((await post({ auto_reply_enabled: true })).status).toBe(200)
    expect(update.mock.calls[0][0]).not.toHaveProperty('phone_app_pause_minutes')
  })

  it.each([[5, 15], [5000, 1440], [90.7, 90], [240, 240]])('stores %s as %s minutes', async (sent, stored) => {
    const update = existingDb()
    expect((await post({ phone_app_pause_minutes: sent })).status).toBe(200)
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ phone_app_pause_minutes: stored }))
  })

  it('saves it on the Bodhinox AI path too', async () => {
    const update = existingDb()
    expect((await post({ key_mode: 'managed', phone_app_pause_minutes: 30 })).status).toBe(200)
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ key_mode: 'managed', phone_app_pause_minutes: 30 }))
  })

  it.each([['60'], [null], [true], [{}]])('refuses %j, writing nothing', async (value) => {
    const update = existingDb()
    expect((await post({ phone_app_pause_minutes: value })).status).toBe(400)
    expect(update).not.toHaveBeenCalled()
  })

  it('stays admin-only: a refused role writes nothing', async () => {
    const update = existingDb()
    mocks.requireRole.mockRejectedValueOnce(new Error('Forbidden'))
    expect((await post({ phone_app_pause_minutes: 60 })).status).toBe(500)
    expect(mocks.requireRole).toHaveBeenCalledWith('admin')
    expect(update).not.toHaveBeenCalled()
  })
})
