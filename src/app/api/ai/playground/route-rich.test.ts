import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  reserveAi: vi.fn(async () => ({ reservation: true })),
  settleAi: vi.fn(async () => {}),
  requireRole: vi.fn(),
  checkRateLimit: vi.fn(),
  loadAiConfig: vi.fn(),
  retrieveKnowledgeScored: vi.fn(),
  loadAgentProfile: vi.fn(),
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: (error: Error) => new Response(error.message, { status: 500 }),
}))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimitResponse: () => new Response(null, { status: 429 }),
  RATE_LIMITS: { aiDraft: {} },
}))
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: mocks.loadAiConfig }))
vi.mock('@/lib/ai/knowledge', () => ({ retrieveKnowledgeScored: mocks.retrieveKnowledgeScored }))
vi.mock('@/lib/ai/agent-profile', async (original) => ({
  ...(await original<typeof import('@/lib/ai/agent-profile')>()),
  loadAgentProfile: mocks.loadAgentProfile,
}))
vi.mock('@/lib/ai/budget', () => ({ reserveAi: mocks.reserveAi, settleAi: mocks.settleAi, failAi: async () => {}, chatTokenEstimate: () => 10 }))

const rich = vi.hoisted(() => ({ rows: [] as unknown[], agent: {} as Record<string, unknown> }))
vi.mock('@/lib/ai/agents', async (original) => ({ ...(await original<typeof import('@/lib/ai/agents')>()), getAgent: async () => rich.agent }))
vi.mock('@/lib/db/tenant', async (original) => ({
  ...(await original<typeof import('@/lib/db/tenant')>()), withTenant: async (_c: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async (sql: TemplateStringsArray) => (process.env.AI_MEDIA_REPLIES_ENABLED === 'true') === sql.join('').includes('ai_agent_files') ? rich.rows : [] }),
}))

import { POST } from './route'

beforeEach(() => {
  mocks.requireRole.mockResolvedValue({ db: {}, accountId: 'account-1', userId: 'agent-1', role: 'agent' })
  mocks.loadAgentProfile.mockResolvedValue(null)
  mocks.checkRateLimit.mockReturnValue({ success: true })
  mocks.loadAiConfig.mockResolvedValue({
    provider: 'gemini', model: 'gemini-3.8-flash', apiKey: 'test-key', baseUrl: null,
    systemPrompt: 'We sell coffee.', isActive: false, autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3, handoffAgentId: null, embeddingsApiKey: null,
  })
  mocks.retrieveKnowledgeScored.mockResolvedValue({
    chunks: [{ id: 'c1', content: 'Our opening hours are 9am to 5pm.', document_id: 'd1', title: 'Hours', source_url: null }],
    retrieval: { lexicalRanks: [0.1] },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const ID = '33333333-3333-4333-8333-333333333333'
const ask = async (text: string) => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  const response = await POST(new Request('https://crm.test/api/ai/playground', { method: 'POST', body: JSON.stringify({ agent_id: ID, messages: [{ role: 'user', content: 'When are you open?' }] }) }))
  return { data: await response.json(), prompt: JSON.parse(fetchMock.mock.calls[0][1].body).systemInstruction.parts[0].text as string }
}
const BUTTONS = 'Morning or evening? [[ACTION {"type":"buttons","options":["Morning","Evening"]}]]'

describe('the test chat shows buttons and allowed messages (v1.5-d)', () => {
  beforeEach(() => {
    vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true')
    rich.agent = { id: ID, name: 'Shop', role: 'sales', instructions: 'Help.', tone: null, is_default: false, rich_replies: true,
      handoff_rules: { keywords: [], on_low_confidence: false, confidence_threshold: 0, max_turns_before_handoff: 0 } }
    rich.rows = [{ kind: 'template', ref_id: ID, title: 'hours', when_to_use: '', data: { id: ID, user_id: ID, name: 'hours', language: 'en', category: 'Utility', status: 'APPROVED', body_text: 'Open 9 to 5', created_at: '' } }]
  })
  afterEach(() => vi.unstubAllEnvs())

  it('adds what the live WhatsApp reply would be', async () => {
    const { data, prompt } = await ask(BUTTONS)
    expect(prompt).toContain('A1 (template) "hours (en)"')
    expect(data).toMatchObject({ reply: 'Morning or evening?', rich: { kind: 'buttons', name: null, text: 'Morning or evening?', options: ['Morning', 'Evening'] } })
    expect((await ask('[[ACTION {"type":"asset","id":"A1"}]]')).data).toMatchObject({ handoff: false, rich: { kind: 'template', name: 'hours (en)', text: 'Open 9 to 5', options: [] } })
  })
  it('names a file it would send, never its address', async () => {
    vi.stubEnv('AI_MEDIA_REPLIES_ENABLED', 'true')
    rich.rows = [{ id: ID, ref_id: ID, title: 'brochure.pdf', when_to_use: '', position: 0, content_type: 'application/pdf', bucket: 'chat-media', object_key: 'secret-key.pdf', deleted: false, in_library: true }]
    const { data, prompt } = await ask('Here you go. [[ACTION {"type":"asset","id":"A1"}]]')
    expect(prompt).toContain('A1 (document) "brochure.pdf"')
    expect(data.rich).toEqual({ kind: 'file', file_kind: 'document', name: 'brochure.pdf', text: 'Here you go.', options: [] })
    expect(JSON.stringify(data) + prompt).not.toMatch(/secret-key|api\/media/)
  })
  it('adds nothing on a handover, without an action or with the switch off', async () => {
    expect((await ask(`${BUTTONS}[[HANDOFF]]`)).data).not.toHaveProperty('rich')
    expect((await ask('We open at 9.')).data).not.toHaveProperty('rich')
    vi.stubEnv('AI_RICH_REPLIES_ENABLED', '')
    const off = await ask(BUTTONS)
    expect(off.prompt).not.toContain('ACTION')
    expect(off.data).toMatchObject({ reply: 'Morning or evening?' })
    expect(off.data).not.toHaveProperty('rich')
  })
})
