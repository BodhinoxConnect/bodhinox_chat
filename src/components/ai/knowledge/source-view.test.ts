import { describe, expect, it } from 'vitest'
import { isCrawled, kindKey, nextAccess, sendsExact, shouldPoll, sourceReason, statusVariant, tooLongForInstagram } from './source-view'

describe('source view helpers', () => {
  it('maps stored reason codes and hides unknown text', () => {
    expect(sourceReason(null)).toBeNull()
    expect(sourceReason('embeddings_key_missing')).toBe('embeddings_key_missing')
    expect(sourceReason('some raw provider message')).toBe('unknown')
    expect(sourceReason('storage_limit')).toBe('storage_limit')
    expect(sourceReason('crawl_partial')).toBe('crawl_partial')
  })

  it('polls only while a source is queued or crawling', () => {
    expect(shouldPoll([{ status: 'ready' }, { status: 'failed' }])).toBe(false)
    expect(shouldPoll([{ status: 'ready' }, { status: 'crawling' }])).toBe(true)
    expect(shouldPoll([{ status: 'queued' }])).toBe(true)
  })

  it('picks badge variants and crawled kinds', () => {
    expect(statusVariant('ready')).toBe('default')
    expect(statusVariant('failed')).toBe('destructive')
    expect(statusVariant('crawling')).toBe('secondary')
    expect(isCrawled('website')).toBe(true)
    expect(isCrawled('file')).toBe(false)
  })
})

describe('kindKey', () => {
  it("names an exact answer only while the feature is on", () => {
    const open = { customer_facing: true, min_role: 'agent' as const }
    const exact = { kind: 'text' as const, qa: true, exact_answer: true, ...open }
    expect(kindKey(exact, true)).toBe('exact')
    expect(kindKey(exact)).toBe('qa')
    expect(kindKey({ kind: 'text', qa: true, ...open }, true)).toBe('qa')
    expect(kindKey({ kind: 'website', ...open }, true)).toBe('website')
  })
  it('does not promise a source that is kept from customer replies', () => {
    for (const closed of [{ customer_facing: false, min_role: 'agent' as const }, { customer_facing: false, min_role: 'admin' as const }]) {
      expect(sendsExact({ exact_answer: true, ...closed })).toBe(false)
      expect(kindKey({ kind: 'text', qa: true, exact_answer: true, ...closed }, true)).toBe('qa')
    }
  })
  it("measures Instagram's limit in bytes, not characters", () => {
    expect(tooLongForInstagram('a'.repeat(1000))).toBe(false)
    expect(tooLongForInstagram('क'.repeat(333))).toBe(false)
    expect(tooLongForInstagram('क'.repeat(334))).toBe(true)
  })
})

describe('nextAccess', () => {
  const open = { min_role: 'agent' as const, customer_facing: true }
  it('turns customer use off when a source becomes admin-only', () => {
    expect(nextAccess(open, { min_role: 'admin' })).toEqual({ min_role: 'admin', customer_facing: false })
  })
  it('keeps customer use when a source goes back to agents', () => {
    expect(nextAccess({ min_role: 'admin', customer_facing: false }, { min_role: 'agent' })).toEqual({ min_role: 'agent', customer_facing: false })
  })
  it('refuses customer use for an admin-only source', () => {
    expect(nextAccess({ min_role: 'admin', customer_facing: false }, { customer_facing: true })).toBeNull()
  })
})
