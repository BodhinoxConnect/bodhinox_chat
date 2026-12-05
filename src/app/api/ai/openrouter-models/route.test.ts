import { afterEach, expect, it, vi } from 'vitest'
const auth = vi.hoisted(() => ({ requireRole: vi.fn() }))
vi.mock('@/lib/auth/account', () => ({ requireRole: auth.requireRole, toErrorResponse: () => new Response(null, { status: 403 }) }))
import { GET } from './route'
import { __resetOpenRouterCatalogueForTests } from '@/lib/ai/openrouter-catalogue'
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); __resetOpenRouterCatalogueForTests() })
it('requires admin access before fetching the fixed public catalogue', async () => {
  auth.requireRole.mockRejectedValue(new Error('forbidden'))
  const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock)
  expect((await GET()).status).toBe(403)
  expect(fetchMock).not.toHaveBeenCalled()
})
it('refuses a member (403) without fetching', async () => {
  auth.requireRole.mockImplementation(async (role: string) => { if (role === 'admin') throw new Error('member is not an admin') })
  const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock)
  expect((await GET()).status).toBe(403)
  expect(fetchMock).not.toHaveBeenCalled()
})
it('returns paid and free text models with prices per million tokens', async () => {
  auth.requireRole.mockResolvedValue({ accountId: 'account' })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: [
    { id: 'acme/paid', name: 'Acme Paid', context_length: 8192, pricing: { prompt: '0.0000005', completion: '0.0000015' }, architecture: { input_modalities: ['text'], output_modalities: ['text'] } },
    { id: 'bad', pricing: { prompt: '-1', completion: '-1' }, architecture: { input_modalities: ['text'], output_modalities: ['text'] } },
  ] })))
  const body = await (await GET()).json()
  expect(body.available).toBe(true)
  expect(body.models).toEqual([
    expect.objectContaining({ id: 'openrouter/free', free: true }),
    { id: 'acme/paid', name: 'Acme Paid', inputPerMillion: 0.5, outputPerMillion: 1.5, contextLength: 8192, free: false },
  ])
})
it('fetches public metadata without transmitting account credentials', async () => {
  auth.requireRole.mockResolvedValue({ accountId: 'account' })
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ data: [] })); vi.stubGlobal('fetch', fetchMock)
  const response = await GET()
  expect((await response.json()).models[0].id).toBe('openrouter/free')
  expect(fetchMock.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/models')
  expect(fetchMock.mock.calls[0][1].headers).toBeUndefined()
  expect(auth.requireRole).toHaveBeenCalledWith('admin')
})
it('keeps the free router usable if the catalogue is unavailable', async () => {
  auth.requireRole.mockResolvedValue({ accountId: 'account' })
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
  expect(await (await GET()).json()).toMatchObject({ available: false, models: [{ id: 'openrouter/free' }] })
})
it('makes no outbound request while the AI kill switch is off', async () => {
  vi.stubEnv('AI_ENABLED', 'false')
  auth.requireRole.mockResolvedValue({ accountId: 'account' })
  const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock)
  expect(await (await GET()).json()).toEqual({ models: [], available: false, disabled: true })
  expect(fetchMock).not.toHaveBeenCalled()
  vi.unstubAllEnvs()
})
