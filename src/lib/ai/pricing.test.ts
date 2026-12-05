import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: async () => { throw new Error('db down') } }))

import { costMicroUsd, priceInEffect, pricingProvider, recordEmbeddingUsage, type ModelPrice } from './pricing'
import { batchTokens } from './embeddings'

const at = (iso: string) => new Date(iso)
const haiku: ModelPrice = { provider: 'anthropic', model: 'claude-haiku-5-5', kind: 'chat', input: 100_000, output: 500_000, effectiveFrom: at('2026-11-03T00:00:00Z') }

describe('costMicroUsd', () => {
  it('prices input and output separately in integer micro-USD', () => {
    // 5,000 in x $0.10/M + 250 out x $0.50/M = 500 + 125 micro-USD.
    expect(costMicroUsd({ promptTokens: 5_000, completionTokens: 250 }, haiku)).toBe(625)
    expect(costMicroUsd({ promptTokens: 0, completionTokens: 0 }, haiku)).toBe(0)
  })

  it('rounds half up and never returns a fraction', () => {
    // 3 x 100,000 / 1e6 = 0.3 -> 0; 5 x 100,000 = 0.5 -> 1; 7 -> 0.7 -> 1.
    expect(costMicroUsd({ promptTokens: 3, completionTokens: 0 }, haiku)).toBe(0)
    expect(costMicroUsd({ promptTokens: 5, completionTokens: 0 }, haiku)).toBe(1)
    expect(costMicroUsd({ promptTokens: 7, completionTokens: 0 }, haiku)).toBe(1)
  })

  it('keeps precision for large counts at high prices', () => {
    const pricey = { input: 50_000_000, output: 250_000_000 }
    expect(costMicroUsd({ promptTokens: 2_000_000_000, completionTokens: 1_000_000_000 }, pricey)).toBe(350_000_000_000)
  })

  it('is null when the model has no price, and treats bad counts as zero', () => {
    expect(costMicroUsd({ promptTokens: 100, completionTokens: 100 }, null)).toBeNull()
    expect(costMicroUsd({ promptTokens: Number.NaN, completionTokens: -5 }, haiku)).toBe(0)
  })
})

describe('priceInEffect', () => {
  const rows: ModelPrice[] = [
    haiku,
    { ...haiku, input: 200_000, effectiveFrom: at('2027-02-01T00:00:00Z') },
    { provider: 'openrouter', model: 'anthropic/claude-haiku-5.5', kind: 'chat', input: 110_000, output: 550_000, effectiveFrom: at('2026-11-03T00:00:00Z') },
    { provider: 'openai', model: 'text-embedding-3-small', kind: 'embedding', input: 20_000, output: 0, effectiveFrom: at('2026-11-03T00:00:00Z') },
  ]

  it('uses the latest price that had started at the time of the call', () => {
    expect(priceInEffect(rows, 'anthropic', 'claude-haiku-5-5', 'chat', at('2027-01-15T00:00:00Z'))?.input).toBe(100_000)
    expect(priceInEffect(rows, 'anthropic', 'claude-haiku-5-5', 'chat', at('2027-03-01T00:00:00Z'))?.input).toBe(200_000)
  })

  it('returns null for an unknown model, another kind, or before any price started', () => {
    expect(priceInEffect(rows, 'anthropic', 'claude-unknown', 'chat')).toBeNull()
    expect(priceInEffect(rows, 'openai', 'text-embedding-3-small', 'chat')).toBeNull()
    expect(priceInEffect(rows, 'anthropic', 'claude-haiku-5-5', 'chat', at('2026-01-01T00:00:00Z'))).toBeNull()
  })

  it('prices OpenRouter calls (logged as openai_compatible) under openrouter, case-insensitively', () => {
    expect(pricingProvider('openai_compatible', 'anthropic/claude-haiku-5.5')).toBe('openrouter')
    expect(pricingProvider('openai_compatible', 'llama3')).toBe('openai_compatible')
    expect(priceInEffect(rows, 'openai_compatible', 'Anthropic/Claude-Haiku-5.5', 'chat')?.input).toBe(110_000)
  })
})

describe('embedding tokens', () => {
  it('uses the provider count, else characters / 4 per text', () => {
    expect(batchTokens({ usage: { prompt_tokens: 12, total_tokens: 12 } }, ['abc'])).toBe(12)
    expect(batchTokens(null, ['abcd', 'abcde'])).toBe(3)
  })
})

describe('recordEmbeddingUsage', () => {
  it('never throws when the database is down, and writes nothing for zero tokens', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(recordEmbeddingUsage('acct', { tokens: 0, model: 'text-embedding-3-small', keySource: 'workspace' })).resolves.toBeUndefined()
    expect(error).not.toHaveBeenCalled()
    await expect(recordEmbeddingUsage('acct', { tokens: 10, model: 'text-embedding-3-small', keySource: 'workspace' })).resolves.toBeUndefined()
    expect(JSON.stringify(error.mock.calls)).not.toContain('db down')
    error.mockRestore()
  })
})
