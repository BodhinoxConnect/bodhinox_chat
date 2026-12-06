import { afterEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  groups: [] as Record<string, unknown>[],
  summary: null as unknown,
  error: null as Error | null,
  contexts: [] as unknown[],
}))
vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: () => new Response(null, { status: 403 }),
}))
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (context: unknown, operation: (tx: unknown) => unknown) => {
    h.contexts.push(context)
    return operation({})
  },
}))
vi.mock('@/lib/ai/usage-summary', async (original) => ({
  ...(await original<typeof import('@/lib/ai/usage-summary')>()),
  readUsageSummary: async () => { if (h.error) throw h.error; return h.summary },
  aiUsageMonthGroups: async () => { if (h.error) throw h.error; return h.groups },
}))

import { GET } from './route'
import { foldUsage, monthDayKeys } from '@/lib/ai/usage-summary'

const ADMIN = { accountId: 'account-1', userId: 'user-1', role: 'admin' }
const group = (day: string, mode: string, calls: number, total: number, model = 'gpt-x') =>
  ({ day, mode, provider: 'openai', model, calls, prompt_tokens: total - calls, completion_tokens: calls, total_tokens: total })
const MONEY = /cost|price|micro|usd|source_key|log_seq/i

afterEach(() => { vi.clearAllMocks(); h.groups = []; h.summary = null; h.error = null; h.contexts = [] })

describe('GET /api/ai/usage', () => {
  it('is admin-only, JSON and CSV alike', async () => {
    h.requireRole.mockRejectedValue(new Error('forbidden'))
    expect((await GET(new Request('https://crm.test/api/ai/usage'))).status).toBe(403)
    expect((await GET(new Request('https://crm.test/api/ai/usage?format=csv'))).status).toBe(403)
    expect(h.requireRole).toHaveBeenCalledWith('admin')
    expect(h.contexts).toEqual([])
  })

  it('returns the month summary from inside the caller\'s workspace tenant', async () => {
    h.requireRole.mockResolvedValue(ADMIN)
    h.summary = { key: 'workspace', credits: { used: 2, plan: 100, packs: 0, limit: 100 } }
    const response = await GET(new Request('https://crm.test/api/ai/usage'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(h.summary)
    expect(h.contexts).toEqual([{ accountId: 'account-1', userId: 'user-1', role: 'admin' }])
  })

  it('downloads the month as CSV with tokens and calls only, never money', async () => {
    h.requireRole.mockResolvedValue(ADMIN)
    h.groups = [group('2027-01-02', 'auto_reply', 2, 30), group('2027-01-02', 'embedding', 1, 400, 'text-embedding-3-small'),
      group('2027-01-03', 'draft', 1, 5, '=HYPERLINK("x")')]
    const response = await GET(new Request('https://crm.test/api/ai/usage?format=csv'))
    expect(response.headers.get('content-type')).toMatch(/text\/csv/)
    expect(response.headers.get('content-disposition')).toMatch(/attachment/)
    const text = await response.text()
    const lines = text.trim().split('\r\n')
    expect(lines[0]).toBe('date,feature,mode,provider,model,calls,prompt_tokens,completion_tokens,total_tokens')
    expect(lines[1]).toBe('2027-01-02,replies,auto_reply,openai,gpt-x,2,28,2,30')
    expect(lines[2]).toBe('2027-01-02,knowledge,embedding,openai,text-embedding-3-small,1,399,1,400')
    // A cell that looks like a formula is neutralised.
    expect(lines[3]).toContain(`"'=HYPERLINK(""x"")"`)
    expect(lines[0]).not.toMatch(MONEY)
  })

  it('answers 500 with a generic message when the read fails', async () => {
    h.error = new Error('relation missing: secret detail')
    h.requireRole.mockResolvedValue(ADMIN)
    for (const url of ['https://crm.test/api/ai/usage', 'https://crm.test/api/ai/usage?format=csv']) {
      const response = await GET(new Request(url))
      expect(response.status).toBe(500)
      expect(JSON.stringify(await response.json())).not.toContain('secret detail')
    }
  })
})

describe('foldUsage', () => {
  it('splits the month into replies, helpers and knowledge indexing, by day and by model', () => {
    const days = ['2027-01-01', '2027-01-02']
    const folded = foldUsage([
      group('2027-01-01', 'auto_reply', 3, 300), group('2027-01-01', 'summary', 2, 40), group('2027-01-02', 'draft', 1, 10),
      group('2027-01-02', 'embedding', 4, 800, 'text-embedding-3-small'), group('2026-12-31', 'auto_reply', 1, 1),
    ], days)
    expect(folded.by_feature).toEqual({ replies: { calls: 4, tokens: 301 }, helpers: { calls: 3, tokens: 50 }, knowledge: { calls: 4, tokens: 800 } })
    expect(folded.daily).toEqual([
      { date: '2027-01-01', tokens: 340, knowledge_tokens: 0, calls: 5 },
      { date: '2027-01-02', tokens: 10, knowledge_tokens: 800, calls: 5 },
    ])
    expect(folded.by_model[0]).toEqual({ provider: 'openai', model: 'text-embedding-3-small', calls: 4, tokens: 800 })
    expect(JSON.stringify(folded)).not.toMatch(MONEY)
  })

  it('lists every day of the billing month so far in India time', () => {
    // 1 Jan 2027 00:00 IST is 31 Dec 2026 18:30 UTC.
    const start = new Date('2026-12-31T18:30:00Z')
    expect(monthDayKeys(start, new Date('2027-01-03T20:00:00Z'))).toEqual(['2027-01-01', '2027-01-02', '2027-01-03', '2027-01-04'])
    expect(monthDayKeys(start, new Date('2026-12-31T19:00:00Z'))).toEqual(['2027-01-01'])
  })
})
