import { afterAll, describe, expect, it, vi } from 'vitest'
import en from '../../../messages/en.json'
import es from '../../../messages/es.json'
import ko from '../../../messages/ko.json'
import hi from './template-library-hi.json'
import pt from '../../../messages/pt.json'

const ORIGINAL_LOCALE = process.env.NEXT_PUBLIC_APP_LOCALE

/** Loads the library and validator against one locale's catalogue. */
async function loadFor(locale: string, messages: unknown) {
  vi.resetModules()
  process.env.NEXT_PUBLIC_APP_LOCALE = locale
  vi.doMock('@app-messages', () => ({ default: messages }))
  const library = await import('./template-library')
  const validators = await import('./template-validators')
  const languages = await import('./template-languages')
  return { ...library, ...validators, ...languages }
}

afterAll(() => {
  vi.doUnmock('@app-messages')
  vi.resetModules()
  if (ORIGINAL_LOCALE === undefined) delete process.env.NEXT_PUBLIC_APP_LOCALE
  else process.env.NEXT_PUBLIC_APP_LOCALE = ORIGINAL_LOCALE
})

describe.each([['en', en], ['es', es], ['pt', pt], ['ko', ko]] as const)('%s template library', (locale, messages) => {
  it('offers at least 28 entries with unique slugs and names', async () => {
    const { listLibraryTemplates } = await loadFor(locale, messages)
    const list = listLibraryTemplates()
    expect(list.length).toBeGreaterThanOrEqual(28)
    expect(new Set(list.map(t => t.slug)).size).toBe(list.length)
    expect(new Set(list.map(t => t.name)).size).toBe(list.length)
  })

  it('every entry passes the standard template validator once its placeholders are replaced', async () => {
    const { listLibraryTemplates, libraryTemplatePayload, validateTemplatePayload, templateLanguageForAppLocale } =
      await loadFor(locale, messages)
    for (const tpl of listLibraryTemplates()) {
      const payload = libraryTemplatePayload(tpl, templateLanguageForAppLocale(locale))
      payload.buttons = payload.buttons?.map(b =>
        b.type === 'URL' ? { ...b, url: 'https://shop.test/orders' }
          : b.type === 'PHONE_NUMBER' ? { ...b, phone_number: '+14155550100' } : b)
      const result = validateTemplatePayload(payload)
      expect(result.headerVarCount, tpl.slug).toBe(0)
      expect(tpl.sample_values.body.length, tpl.slug).toBe(result.bodyVarCount)
      expect(result.bodyVarCount, tpl.slug).toBeGreaterThan(0)
    }
  })

  it.each(['default', 'hi'] as const)('no entry is flagged by the structure check in the editor (%s wording)', async (wording) => {
    const { listLibraryTemplates } = await loadFor(locale, messages)
    const { checkTemplateStructure } = await import('./template-ai')
    for (const tpl of listLibraryTemplates(wording)) {
      const issues = checkTemplateStructure({ kind: 'standard', body_text: tpl.body_text, body_samples: tpl.sample_values.body })
      expect(issues, tpl.slug).toEqual([])
    }
  })

  it('refuses to submit an entry that still has its placeholder link or number', async () => {
    const { listLibraryTemplates, libraryTemplatePayload, validateTemplatePayload, templateLanguageForAppLocale, LIBRARY_URL_PLACEHOLDER, LIBRARY_PHONE_PLACEHOLDER } =
      await loadFor(locale, messages)
    const { getT } = await import('@/lib/i18n/translate')
    const t = getT('Validation.templates')
    // The campaign "Book now" preset (template-library-booking.ts) carries the real tracked link, not a placeholder.
    const withCta = listLibraryTemplates().filter(tpl => tpl.slug !== 'appointment_book_now' && tpl.buttons?.some(b => b.type === 'URL' || b.type === 'PHONE_NUMBER'))
    expect(withCta.length).toBeGreaterThan(0)
    for (const tpl of withCta) {
      const n = tpl.buttons!.findIndex(b => b.type === 'URL' || b.type === 'PHONE_NUMBER') + 1
      const message = tpl.buttons![n - 1].type === 'URL'
        ? t('buttonPlaceholderUrl', { n, url: LIBRARY_URL_PLACEHOLDER })
        : t('buttonPlaceholderPhone', { n, phone: LIBRARY_PHONE_PLACEHOLDER })
      expect(() => validateTemplatePayload(libraryTemplatePayload(tpl, templateLanguageForAppLocale(locale))), tpl.slug).toThrow(message)
    }
  })

  it('never starts or ends a body with a variable', async () => {
    const { listLibraryTemplates } = await loadFor(locale, messages)
    for (const tpl of listLibraryTemplates()) {
      const body = tpl.body_text.trim()
      expect(body, tpl.slug).not.toMatch(/^\{\{\d+\}\}/)
      expect(body, tpl.slug).not.toMatch(/\{\{\d+\}\}$/)
    }
  })

  it('keeps variables contiguous and leaves no unresolved ICU params', async () => {
    const { listLibraryTemplates, extractVariableIndices } = await loadFor(locale, messages)
    for (const tpl of listLibraryTemplates()) {
      const indices = extractVariableIndices(tpl.body_text)
      expect(indices, tpl.slug).toEqual(indices.map((_, i) => i + 1))
      const visible = [tpl.title, tpl.description, tpl.header?.text, tpl.body_text, tpl.footer_text, ...(tpl.buttons ?? []).map(b => b.text)]
      for (const text of visible) expect(text ?? '', tpl.slug).not.toMatch(/\{v\d|TemplateLibrary\./)
      for (const s of tpl.sample_values.body) expect(s.trim(), tpl.slug).not.toBe('')
    }
  })

  it('files every entry under exactly one use case, each with entries', async () => {
    const { listLibraryTemplates, TEMPLATE_LIBRARY_USE_CASES, USE_CASE_SLUGS } = await loadFor(locale, messages)
    const list = listLibraryTemplates()
    const listed = Object.values(USE_CASE_SLUGS).flat()
    expect(new Set(listed).size, 'a slug is under two use cases').toBe(listed.length)
    expect([...listed].sort()).toEqual(list.map(t => t.slug).sort())
    for (const useCase of TEMPLATE_LIBRARY_USE_CASES) expect(list.some(t => t.use_case === useCase), useCase).toBe(true)
    const bySlug = Object.fromEntries(list.map(t => [t.slug, t.use_case]))
    expect(bySlug).toMatchObject({ flash_sale: 'offers', festival_greeting: 'festivals', abandoned_cart: 'cart', order_confirmation: 'orders', appointment_reminder: 'appointments', appointment_book_now: 'appointments' })
  })

  it('uses only Marketing or Utility, known industries and placeholder CTAs', async () => {
    const { listLibraryTemplates, TEMPLATE_LIBRARY_INDUSTRIES, libraryIndustryLabel, LIBRARY_URL_PLACEHOLDER, LIBRARY_PHONE_PLACEHOLDER } =
      await loadFor(locale, messages)
    const list = listLibraryTemplates()
    for (const tpl of list) {
      expect(['Marketing', 'Utility'], tpl.slug).toContain(tpl.category)
      expect(TEMPLATE_LIBRARY_INDUSTRIES, tpl.slug).toContain(tpl.industry)
      for (const b of tpl.buttons ?? []) {
        // The "Book now" preset's button is the tracked campaign link (`${origin}/r/{{1}}`).
        if (b.type === 'URL' && tpl.slug === 'appointment_book_now') expect(b.url.endsWith('/r/{{1}}')).toBe(true)
        else if (b.type === 'URL') expect(b.url).toBe(LIBRARY_URL_PLACEHOLDER)
        if (b.type === 'PHONE_NUMBER') expect(b.phone_number).toBe(LIBRARY_PHONE_PLACEHOLDER)
      }
    }
    for (const industry of TEMPLATE_LIBRARY_INDUSTRIES) {
      expect(list.some(t => t.industry === industry), industry).toBe(true)
      expect(libraryIndustryLabel(industry)).not.toBe(`TemplateLibrary.industries.${industry}`)
    }
  })
})

describe('Hindi wording (v3.1-d)', () => {
  type Text = { header?: string; body: string; footer?: string; buttons?: Record<string, string>; samples: string }
  const english = en.TemplateLibrary as unknown as Record<string, Text>
  const hindi = hi as unknown as Record<string, Text>
  const variables = (text: string) => [...new Set(text.match(/\{v\d+\}/g) ?? [])].sort()

  it('covers every entry and nothing else, part by part', async () => {
    const { listLibraryTemplates } = await loadFor('en', en)
    expect(Object.keys(hindi).sort()).toEqual(listLibraryTemplates().map(t => t.slug).sort())
    for (const [slug, text] of Object.entries(hindi)) {
      const source = english[slug]
      const parts = Object.keys(source).filter(key => key !== 'title' && key !== 'description').sort()
      expect(Object.keys(text).sort(), slug).toEqual(parts)
      expect(Object.keys(text.buttons ?? {}).sort(), slug).toEqual(Object.keys(source.buttons ?? {}).sort())
      expect(variables(text.body), slug).toEqual(variables(source.body))
      expect(text.samples.split('|').length, slug).toBe(variables(text.body).length)
      expect(text.body, slug).toMatch(/[\u0900-\u097F]/)
      expect(text.body, slug).not.toMatch(/^\s*\{v|\{v\d+\}\s*$/)
    }
  })

  it('passes the template validator as a Hindi template once its placeholders are replaced', async () => {
    const { listLibraryTemplates, libraryTemplatePayload, validateTemplatePayload } = await loadFor('en', en)
    for (const tpl of listLibraryTemplates('hi')) {
      const payload = libraryTemplatePayload(tpl, 'hi')
      payload.buttons = payload.buttons?.map(b =>
        b.type === 'URL' ? { ...b, url: 'https://shop.test/orders' }
          : b.type === 'PHONE_NUMBER' ? { ...b, phone_number: '+14155550100' } : b)
      const result = validateTemplatePayload(payload)
      expect(tpl.sample_values.body.length, tpl.slug).toBe(result.bodyVarCount)
      expect(JSON.stringify(tpl), tpl.slug).not.toMatch(/\{v\d|TemplateLibrary\./)
    }
  })

  it('labels every stop-promotions button with words that opt the customer out, in both wordings', async () => {
    const { listLibraryTemplates } = await loadFor('en', en)
    const { quickReplyOptOut } = await import('@/lib/contacts/consent')
    const standard = listLibraryTemplates(), inHindi = listLibraryTemplates('hi')
    let found = 0
    standard.forEach((tpl, i) => tpl.buttons?.forEach((button, n) => {
      const isStop = button.type === 'QUICK_REPLY' && /stop/i.test(button.text)
      if (isStop) found++
      for (const label of [button.text, inHindi[i].buttons![n].text])
        expect(quickReplyOptOut(label, label), `${tpl.slug}: ${label}`).toBe(isStop ? 'opt_out' : null)
    }))
    expect(found).toBeGreaterThanOrEqual(3)
  })

  it('leaves the default wording, titles and structure as they were', async () => {
    const { listLibraryTemplates } = await loadFor('en', en)
    const standard = listLibraryTemplates()
    expect(listLibraryTemplates('default')).toBe(standard)
    listLibraryTemplates('hi').forEach((tpl, i) => {
      expect([tpl.slug, tpl.name, tpl.title, tpl.description, tpl.buttons?.map(b => b.type)])
        .toEqual([standard[i].slug, standard[i].name, standard[i].title, standard[i].description, standard[i].buttons?.map(b => b.type)])
      expect(standard[i].body_text).not.toMatch(/[\u0900-\u097F]/)
    })
  })
})
