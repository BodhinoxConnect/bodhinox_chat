import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetOpenRouterCatalogueForTests, CATALOGUE_TTL_MS, fetchOpenRouterCatalogueFresh, getOpenRouterCatalogue } from './openrouter-catalogue'

const catalogue = (...ids: string[]) => Response.json({ data: ids.map((id) => ({
  id, name: id, pricing: { prompt: '0.000001', completion: '0.000002' }, architecture: { input_modalities: ['text'], output_modalities: ['text'] },
})) })

beforeEach(() => { __resetOpenRouterCatalogueForTests(); vi.useFakeTimers({ now: new Date('2026-12-05T10:00:00Z'), toFake: ['Date'] }) })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('getOpenRouterCatalogue', () => {
  it('fetches the public catalogue once an hour without any credentials', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => catalogue('a/one'))
    vi.stubGlobal('fetch', fetchMock)
    expect((await getOpenRouterCatalogue()).models.map((m) => m.id)).toEqual(['openrouter/free', 'a/one'])
    await getOpenRouterCatalogue()
    vi.setSystemTime(Date.now() + CATALOGUE_TTL_MS - 1000)
    await getOpenRouterCatalogue()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/models')
    expect(fetchMock.mock.calls[0][1].headers).toBeUndefined()
    vi.setSystemTime(Date.now() + 2000)
    await getOpenRouterCatalogue()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('shares one fetch between concurrent requests', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => catalogue('a/one'))
    vi.stubGlobal('fetch', fetchMock)
    await Promise.all([getOpenRouterCatalogue(), getOpenRouterCatalogue(), getOpenRouterCatalogue()])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('serves the last good copy when a refresh fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(catalogue('a/one')).mockRejectedValue(new Error('offline')))
    await getOpenRouterCatalogue()
    vi.setSystemTime(Date.now() + CATALOGUE_TTL_MS + 1)
    expect(await getOpenRouterCatalogue()).toMatchObject({ available: true, models: [{ id: 'openrouter/free' }, { id: 'a/one' }] })
  })

  it('offers only the free router when nothing was ever fetched, and does not retry on every request', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('nope', { status: 500 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await getOpenRouterCatalogue()).toEqual({ available: false, models: [expect.objectContaining({ id: 'openrouter/free' })] })
    await getOpenRouterCatalogue()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('refuses an oversized or non-JSON response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('x', { headers: { 'content-length': String(50 * 1024 * 1024) } })))
    expect((await getOpenRouterCatalogue()).available).toBe(false)
    __resetOpenRouterCatalogueForTests()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>')))
    expect((await getOpenRouterCatalogue()).available).toBe(false)
  })
})

describe('fetchOpenRouterCatalogueFresh', () => {
  it('asks again although a copy is cached, and leaves that copy as it was', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(catalogue('a/one')).mockResolvedValueOnce(catalogue('b/two')))
    await getOpenRouterCatalogue()
    expect((await fetchOpenRouterCatalogueFresh())?.map((m) => m.id)).toEqual(['openrouter/free', 'b/two'])
    expect((await getOpenRouterCatalogue()).models.map((m) => m.id)).toEqual(['openrouter/free', 'a/one'])
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('returns null, never the cached copy, when the catalogue cannot be read', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(catalogue('a/one'))
      .mockResolvedValueOnce(new Response('nope', { status: 500 }))
      .mockResolvedValueOnce(new Response('x', { headers: { 'content-length': String(50 * 1024 * 1024) } }))
      .mockResolvedValueOnce(new Response('<html>'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response('{}'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'busy', code: 503 } })))
      .mockResolvedValueOnce(new Response('{"data":[]}'))
    vi.stubGlobal('fetch', fetchMock)
    await getOpenRouterCatalogue()
    for (let i = 0; i < 7; i++) expect(await fetchOpenRouterCatalogueFresh(), `answer ${i + 1}`).toBeNull()
    expect(await getOpenRouterCatalogue()).toMatchObject({ available: true, models: [{ id: 'openrouter/free' }, { id: 'a/one' }] })
  })
})
