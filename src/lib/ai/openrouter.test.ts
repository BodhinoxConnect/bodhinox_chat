import { describe, expect, it } from 'vitest'
import { formatPricePerMillion, isOpenRouterBaseUrl, MAX_CATALOGUE_MODELS, MAX_MODEL_NAME_CHARS, parseOpenRouterCatalogue } from './openrouter'

const row = (id: unknown, prompt: unknown = '0.000003', completion: unknown = '0.000015', extra: Record<string, unknown> = {}) => ({
  id, name: typeof id === 'string' ? `Model ${id}` : 'x', context_length: 128000,
  pricing: { prompt, completion }, architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, ...extra,
})

describe('OpenRouter preset', () => {
  it('recognizes only the official endpoint', () => {
    expect(isOpenRouterBaseUrl('https://openrouter.ai/api/v1/')).toBe(true)
    expect(isOpenRouterBaseUrl('https://openrouter.ai/api/v1/chat/completions')).toBe(true)
    expect(isOpenRouterBaseUrl('https://OPENROUTER.AI:443/api/v1')).toBe(true)
    expect(isOpenRouterBaseUrl('https://openrouter.ai.evil.test/api/v1')).toBe(false)
    expect(isOpenRouterBaseUrl('https://openrouter.ai/api/v1?redirect=1')).toBe(false)
  })
})

describe('parseOpenRouterCatalogue', () => {
  it('keeps paid and free text models with prices per million tokens, the free router first, the rest by name', () => {
    const models = parseOpenRouterCatalogue({ data: [
      row('z/paid'), row('a/free:free', '0', '0'), row('image/only', '0', '0', { architecture: { input_modalities: ['text'], output_modalities: ['image'] } }),
    ] })
    expect(models.map((m) => m.id)).toEqual(['openrouter/free', 'a/free:free', 'z/paid'])
    expect(models[0]).toMatchObject({ free: true, inputPerMillion: 0 })
    expect(models[1]).toMatchObject({ free: true, inputPerMillion: 0, outputPerMillion: 0, contextLength: 128000 })
    expect(models[2]).toEqual({ id: 'z/paid', name: 'Model z/paid', inputPerMillion: 3, outputPerMillion: 15, contextLength: 128000, free: false })
  })

  it('a zero price on one side only is not free', () => {
    expect(parseOpenRouterCatalogue({ data: [row('trap:free', '0', '0.000001')] })[1]).toMatchObject({ free: false, outputPerMillion: 1 })
  })

  it('drops hostile rows: wrong types, negative, huge or non-numeric prices, bad ids, request fees, missing parts', () => {
    const hostile = [
      null, 'string', 42, [], {},
      row(123), row(''), row('a'.repeat(201)), row('has space'), row('<script>'), row('../etc'),
      row('neg/in', '-1', '0'), row('neg/out', '0', '-0.000001'), row('huge/in', '1', '0'), row('nan/in', 'NaN', '0'),
      row('inf/in', 'Infinity', '0'), row('obj/in', { v: 1 }, '0'), row('blank/in', ' ', '0'), row('long/in', '0'.repeat(40), '0'),
      row('nopricing', '0', '0', { pricing: null }), row('noarch', '0', '0', { architecture: 'text' }),
      row('fee/model', '0', '0', { pricing: { prompt: '0', completion: '0', request: '0.01' } }),
      row('openrouter/free', '1', '1'),
    ]
    expect(parseOpenRouterCatalogue({ data: hostile }).map((m) => m.id)).toEqual(['openrouter/free'])
  })

  it('cleans and caps names, ignores bad context lengths and duplicate ids', () => {
    const models = parseOpenRouterCatalogue({ data: [
      row('x/one', '0', '0', { name: `\u202eEvil\u0000 ${'n'.repeat(5000)}`, context_length: -5 }),
      row('x/one', '0', '0', { name: 'Second copy' }),
      row('x/two', '0', '0', { name: 7, context_length: 1.5 }),
    ] })
    expect(models).toHaveLength(3)
    expect(models.find((m) => m.id === 'x/one')!.name.startsWith('Evil n')).toBe(true)
    expect(Array.from(models.find((m) => m.id === 'x/one')!.name)).toHaveLength(MAX_MODEL_NAME_CHARS)
    expect(models.find((m) => m.id === 'x/one')!.contextLength).toBeNull()
    expect(models.find((m) => m.id === 'x/two')).toMatchObject({ name: 'x/two', contextLength: null })
  })

  it(`reads at most ${MAX_CATALOGUE_MODELS} rows`, () => {
    const data = Array.from({ length: MAX_CATALOGUE_MODELS + 500 }, (_, i) => row(`m/${i}`))
    expect(parseOpenRouterCatalogue({ data })).toHaveLength(MAX_CATALOGUE_MODELS + 1)
  })

  it('keeps the automatic free router available when the catalogue is malformed', () => {
    for (const value of [null, undefined, 'x', { data: 'nope' }, { data: null }]) {
      expect(parseOpenRouterCatalogue(value).map((m) => m.id)).toEqual(['openrouter/free'])
    }
  })

  it('formats prices per million for display', () => {
    expect(formatPricePerMillion(0)).toBe('$0')
    expect(formatPricePerMillion(3)).toBe('$3')
    expect(formatPricePerMillion(0.15)).toBe('$0.15')
    expect(formatPricePerMillion(0.0375)).toBe('$0.0375')
    expect(formatPricePerMillion(12.345)).toBe('$12.35')
  })
})
