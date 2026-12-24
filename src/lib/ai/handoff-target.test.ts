import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ withTenant: vi.fn(), eligible: new Set<string>(), eligibleForAssignTo: vi.fn(), lastHandlersTx: vi.fn() }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ worker: true }) }))
vi.mock('@/lib/inbox/routing', () => ({ eligibleForAssignTo: h.eligibleForAssignTo }))
vi.mock('@/lib/inbox/handling-history', () => ({ lastHandlersTx: h.lastHandlersTx }))

import { resolveHandoffTarget } from './handoff-target'

const CONV = { channel: 'whatsapp', whatsapp_config_id: 'n1', instagram_account_id: null }
const run = (rules: Parameters<typeof resolveHandoffTarget>[0]['rules'], workspaceAgentId: string | null = 'boss') =>
  resolveHandoffTarget({ accountId: 'acct-1', conversationId: 'c', contactId: 'k', rules, workspaceAgentId })

beforeEach(() => {
  vi.clearAllMocks()
  h.eligible = new Set()
  h.withTenant.mockReset().mockImplementation((_c: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => [CONV] }))
  h.eligibleForAssignTo.mockImplementation(async (_tx: unknown, _a: string, assignTo: unknown) => ({ assignTo, eligible: h.eligible }))
  for (const level of ['info', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

it('the default is the workspace person and the queue is nobody, without a query', async () => {
  expect(await run({})).toBe('boss')
  expect(await run({ handoff_to: 'queue' })).toBeNull()
  expect(h.withTenant).not.toHaveBeenCalled()
})

it('a person gets it when they can take this chat now, else the workspace person, else the queue', async () => {
  const rules = { handoff_to: 'person' as const, handoff_user_id: 'p' }
  h.eligible = new Set(['p'])
  expect(await run(rules)).toBe('p')
  expect(h.withTenant).toHaveBeenCalledWith({ accountId: 'acct-1', role: 'owner' }, expect.any(Function), { worker: true })
  expect(h.eligibleForAssignTo).toHaveBeenCalledWith(expect.anything(), 'acct-1', expect.anything(), CONV)
  h.eligible = new Set()
  expect(await run(rules)).toBe('boss')
  expect(await run(rules, null)).toBeNull()
})

it('the last handler is the newest one who can still take it', async () => {
  h.lastHandlersTx.mockResolvedValue(['left', 'second', 'third'])
  h.eligible = new Set(['third', 'second'])
  expect(await run({ handoff_to: 'last_handler' })).toBe('second')
  h.lastHandlersTx.mockResolvedValue([])
  expect(await run({ handoff_to: 'last_handler' })).toBe('boss')
})

it('a failed read falls back and never throws', async () => {
  h.withTenant.mockRejectedValue(new Error('db down'))
  expect(await run({ handoff_to: 'last_handler' })).toBe('boss')
})
