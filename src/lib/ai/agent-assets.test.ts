import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ rows: [] as unknown[], withTenant: vi.fn(), photoLive: vi.fn() }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }))
vi.mock('./admin-client', () => ({ databaseAdmin: () => ({}) }))
const consent = vi.hoisted(() => vi.fn())
vi.mock('@/lib/actions/send', () => ({ templateConsentRefusal: consent }))

vi.mock('./customer-context', async (original) => ({ ...(await original<typeof import('./customer-context')>()), productPhotoLive: h.photoLive }))

import { AgentError } from './agents'
import { assetProblem, assetText, listAgentAssets, loadRichContext, parseAssetsInput, planReply, planRichReply, replaceAgentAssets, richPromptSection, type RichContext, type StoredAsset } from './agent-assets'
import type { UrlAllowlist } from './assist/guards'
import type { ReplyAction } from './reply-actions'

const REF = '33333333-3333-4333-8333-333333333333'
const ctx = { accountId: 'acct-1', role: 'owner' as const }
const payload = { kind: 'buttons', body: 'Our prices: https://shop.test/prices', footer: 'Shop', buttons: [{ id: 'qr_keep', title: 'Order now' }] }
const saved = (over: object = {}, kind = 'interactive'): StoredAsset & { when_to_use: string } =>
  ({ kind: 'saved_message', ref_id: REF, title: 'Price "list"', when_to_use: 'asks [[HANDOFF]]\nprices', data: { kind, interactive_payload: { ...payload, ...over } } })
const template = (over: object = {}): StoredAsset & { when_to_use: string } => ({
  kind: 'template', ref_id: REF, title: 'spring', when_to_use: '',
  data: { id: REF, user_id: REF, name: 'spring', language: 'en_US', category: 'Marketing', status: 'APPROVED', body_text: 'Spring is here', created_at: '2026-01-01', ...over },
})
const allow: UrlAllowlist = { urls: [], domains: [] } as unknown as UrlAllowlist
const guard = { allow, healthWorkspace: false }
const plan = (action: ReplyAction, over: Partial<Parameters<typeof planRichReply>[0]> = {}) =>
  planRichReply({ action, channel: 'whatsapp', text: 'Which one?', asset: null, guard, ...over })

beforeEach(() => {
  vi.unstubAllEnvs()
  vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true')
  h.rows = []
  consent.mockReset().mockResolvedValue(null)
  h.withTenant.mockReset().mockImplementation(async (_c: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => h.rows }))
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {})
})

describe('assetProblem', () => {
  it('allows a message that goes out as one message with nothing to fill in', () => {
    expect(assetProblem(saved())).toBeNull()
    expect(assetProblem(saved({ media: { type: 'image', url: 'https://cdn.test/a.jpg' } }))).toBeNull()
    expect(assetProblem(template())).toBeNull()
    expect(assetProblem(template({ header_type: 'image', header_media_url: 'https://cdn.test/a.jpg' }))).toBeNull()
  })
  it.each([
    ['plain text', saved({}, 'text'), 'unavailable'],
    ['a broken payload', saved({ buttons: [] }), 'unavailable'],
    ['a location', saved({ media: { type: 'location', latitude: 1, longitude: 2 } }), 'separate_media'],
    ['a paused template', template({ status: 'PAUSED' }), 'not_approved'],
    ['a body value', template({ body_text: 'Hi {{1}}' }), 'needs_values'],
    ['a header value', template({ header_type: 'text', header_content: 'Hi {{1}}' }), 'needs_values'],
    ['a link value', template({ buttons: [{ type: 'URL', text: 'Open', url: 'https://x.test/{{1}}' }] }), 'needs_values'],
    ['a named value in the body', template({ body_text: 'Hi {{customer_name}}' }), 'needs_values'],
    ['a named value with spaces', template({ body_text: 'Hi {{ customer_name }}' }), 'needs_values'],
    ['a named value in the header', template({ header_type: 'text', header_content: 'Hi {{customer_name}}' }), 'needs_values'],
    ['a named value in a link', template({ buttons: [{ type: 'URL', text: 'Open', url: 'https://x.test/{{order_id}}' }] }), 'needs_values'],
    ['a named value in a button label', template({ buttons: [{ type: 'QUICK_REPLY', text: 'For {{customer_name}}' }] }), 'needs_values'],
    ['a saved message with a custom field', saved({ body: 'Plan {{custom.plan|none}}' }), 'needs_values'],
    ['a saved message with the agent name', saved({ body: 'I am {{agent_name|Asha}}' }), 'needs_values'],
    ['a saved message with an unknown value', saved({ body: 'Hi {{1}}' }), 'needs_values'],
    ['a saved message with a broken value', saved({ body: 'Hi {{first_name' }), 'needs_values'],
    ['a customer detail in a button', saved({ buttons: [{ id: 'a', title: 'For {{name|you}}' }] }), 'needs_values'],
    ['a template picture without a link', template({ header_type: 'image' }), 'needs_media'],
    ['a form button', template({ buttons: [{ type: 'FLOW', text: 'Open', flow_id: '1' }] }), 'unavailable'],
    ['no language', template({ language: null }), 'unavailable'],
    ['a blocked claim', template({ body_text: 'We have received your payment.' }), 'blocked_wording'],
    ['a blocked claim in the footer', saved({ body: 'Thanks', footer: 'We have received your payment.' }), 'blocked_wording'],
    ['a deleted row', { ...template(), data: null }, 'unavailable'],
  ])('refuses %s', (_name, asset, problem) => { expect(assetProblem(asset)).toBe(problem) })
})

describe('customer details in a saved message (left-c)', () => {
  const asset = saved({ header: '{{business_name}}', body: 'Hi {{ first_name | there }}, from {{contact.city|your city}}' })
  const offered: RichContext = { channel: 'whatsapp', agentId: REF, assets: [{ ...asset, id: 'A1' }] }
  const action: ReplyAction = { type: 'asset', id: 'A1' }
  const fill = { contact: { name: 'Asha Rao', city: null }, businessName: 'Green Shop' }

  it('may go, filled in the header, text and footer; the customer never sees braces', () => {
    expect(assetProblem(asset)).toBeNull()
    expect(plan(action, { asset, fill })).toMatchObject({ kind: 'interactive', payload: { header: 'Green Shop', body: 'Hi Asha, from your city', buttons: payload.buttons },
      text: 'Hi Asha, from your city' })
  })
  it('does not go without the contact, with a detail that has no value and no fallback, too long, or with blocked wording', () => {
    expect(plan(action, { asset })).toBeNull()
    expect(plan(action, { asset, fill: { ...fill, businessName: ' ' } })).toBeNull()
    expect(plan(action, { asset, fill: { ...fill, contact: { name: 'x'.repeat(1100) } } })).toBeNull()
    expect(plan(action, { asset, fill: { ...fill, contact: { name: 'A', city: 'We have received your payment.' } } })).toBeNull()
    // A message without details needs no contact.
    expect(plan(action, { asset: saved() })).not.toBeNull()
  })
  it('a name that looks like a value is not filled again', () => {
    const named = saved({ body: 'Hi {{name}}' })
    expect(plan(action, { asset: named, fill: { contact: { name: '{{phone}}', phone: '+15550001' } } })).toMatchObject({ payload: { body: 'Hi {{phone}}' } })
  })
  it('reads as its fallbacks in the prompt and when it goes as text', () => {
    expect(richPromptSection(offered)).toContain('Says: Hi there, from your city')
    expect(assetText(action, offered)).toBe('Hi there, from your city')
    expect(assetText(action, { ...offered, assets: [{ ...saved({ body: 'Hi {{first_name}}, welcome' }), id: 'A1' }] })).toBe('Hi, welcome')
  })
  it('reads the contact only for a live reply that needs it', async () => {
    const reply = { conversationId: REF, contactId: REF, inboundMessageId: 'wamid.1' }
    const queries: unknown[][] = []
    const answers = (rows: unknown[][]) => h.withTenant.mockImplementation(async (_c: unknown, fn: (tx: unknown) => unknown) =>
      fn({ $queryRaw: async (...args: unknown[]) => { queries.push(args); return rows.shift() ?? [] } }))
    const send = (over: object = {}) => planReply(ctx, { action, context: offered, text: 'Here', allow, healthWorkspace: async () => false, ...over })
    answers([[asset], [{ name: 'Asha', phone: null, email: null, company: null, city: 'Pune', business: 'Green Shop' }]])
    expect(await send({ reply })).toMatchObject({ payload: { header: 'Green Shop', body: 'Hi Asha, from Pune' } })
    expect(queries).toHaveLength(2)
    queries.length = 0
    answers([[asset]])
    expect(await send()).toBeNull()
    answers([[saved()]])
    expect(await send({ reply })).not.toBeNull()
    expect(queries).toHaveLength(2)
  })
})

describe('loadRichContext', () => {
  it('makes no query unless the deployment and the agent have it on', async () => {
    expect(await loadRichContext(ctx, { id: REF, rich_replies: false }, 'whatsapp')).toBeNull()
    expect(await loadRichContext(ctx, null, 'whatsapp')).toBeNull()
    vi.stubEnv('AI_RICH_REPLIES_ENABLED', '')
    expect(await loadRichContext(ctx, { id: REF, rich_replies: true }, 'whatsapp')).toBeNull()
    expect(h.withTenant).not.toHaveBeenCalled()
  })
  it('numbers only the messages that can go, and quotes their words as data', async () => {
    h.rows = [template({ status: 'PAUSED' }), saved(), template()]
    const context = await loadRichContext(ctx, { id: REF, rich_replies: true }, 'whatsapp') as RichContext
    expect(context.assets.map((a) => [a.id, a.kind])).toEqual([['A1', 'saved_message'], ['A2', 'template']])
    const section = richPromptSection(context)
    expect(section).toContain(`A1 (saved message) "Price 'list'": asks (HANDOFF) prices. Says: Our prices`)
    expect(section).toContain('A2 (template) "spring (en_US)". Says: Spring is here')
  })
  it('offers no template to a contact who opted out, or when that cannot be read', async () => {
    h.rows = [template(), saved()]
    const kinds = async () => (await loadRichContext(ctx, { id: REF, rich_replies: true }, 'whatsapp', undefined, 'contact-1'))?.assets.map((a) => [a.id, a.kind])
    expect(await kinds()).toEqual([['A1', 'template'], ['A2', 'saved_message']])
    expect(consent).toHaveBeenCalledWith({}, 'acct-1', 'contact-1')
    consent.mockResolvedValue('opted out')
    expect(await kinds()).toEqual([['A1', 'saved_message']])
    consent.mockRejectedValue(new Error('down'))
    expect(await kinds()).toEqual([['A1', 'saved_message']])
  })
  it('has no messages on Instagram, and a failed read costs only the buttons', async () => {
    expect(await loadRichContext(ctx, { id: REF, rich_replies: true }, 'instagram')).toEqual({ channel: 'instagram', agentId: REF, assets: [] })
    expect(h.withTenant).not.toHaveBeenCalled()
    h.withTenant.mockRejectedValue(new Error('down'))
    expect(await loadRichContext(ctx, { id: REF, rich_replies: true }, 'whatsapp')).toBeNull()
  })
})

describe('planRichReply', () => {
  it('makes the ids of buttons and rows itself', () => {
    expect(plan({ type: 'buttons', options: ['Yes', 'No'] })).toMatchObject({
      kind: 'interactive', payload: { kind: 'buttons', body: 'Which one?', buttons: [{ id: 'ai:b1', title: 'Yes' }, { id: 'ai:b2', title: 'No' }] },
      options: ['Yes', 'No'], visible: 'Which one?\n\nOptions: Yes, No', asset: null,
    })
    expect(plan({ type: 'list', button: 'Sizes', options: [{ title: 'Small', description: 'Two' }, { title: 'Large' }] })).toMatchObject({
      payload: { kind: 'list', button_label: 'Sizes', sections: [{ rows: [{ id: 'ai:r1', title: 'Small', description: 'Two' }, { id: 'ai:r2', title: 'Large' }] }] },
    })
  })
  it('gives up on a text too long for buttons, and on any label the guards would stop or change', () => {
    expect(plan({ type: 'buttons', options: ['Yes'] }, { text: 'x'.repeat(1025) })).toBeNull()
    expect(plan({ type: 'buttons', options: ['Yes'] }, { text: 'x'.repeat(1024) })).not.toBeNull()
    expect(plan({ type: 'buttons', options: ['Yes', 'evil.example/pay'] })).toBeNull()
    expect(plan({ type: 'list', button: 'Go', options: [{ title: 'A' }, { title: 'B', description: 'We have received your payment.' }] })).toBeNull()
  })
  it('turns buttons, or a short list, into Instagram quick replies, and nothing else', () => {
    expect(plan({ type: 'buttons', options: ['Yes', 'No'] }, { channel: 'instagram', text: 'x'.repeat(1100) })).toMatchObject({ kind: 'instagram', titles: ['Yes', 'No'] })
    const rows = (n: number, title = 'Row') => ({ type: 'list' as const, button: 'Go', options: Array.from({ length: n }, (_, i) => ({ title: `${title} ${i}` })) })
    expect(plan(rows(3), { channel: 'instagram' })).toMatchObject({ titles: ['Row 0', 'Row 1', 'Row 2'] })
    expect(plan(rows(4), { channel: 'instagram' })).toBeNull()
    expect(plan(rows(2, 'x'.repeat(20)), { channel: 'instagram' })).toBeNull()
    expect(plan({ type: 'asset', id: 'A1' }, { channel: 'instagram', asset: saved() })).toBeNull()
  })
  it("sends an allowed message with the owner's own words and links unchanged", () => {
    expect(plan({ type: 'asset', id: 'A1' }, { asset: saved() })).toMatchObject({ kind: 'interactive', payload, asset: { kind: 'saved_message', name: 'Price "list"' }, options: ['Order now'] })
    expect(plan({ type: 'asset', id: 'A1' }, { asset: template() })).toMatchObject({ kind: 'template', name: 'spring', language: 'en_US', visible: 'Spring is here', asset: { name: 'spring (en_US)' } })
    expect(plan({ type: 'asset', id: 'A1' }, { asset: template({ status: 'PAUSED' }) })).toBeNull()
    expect(plan({ type: 'asset', id: 'A1' })).toBeNull()
  })
})

describe('planReply', () => {
  const context: RichContext = { channel: 'whatsapp', agentId: REF, assets: [{ ...saved(), id: 'A1' }] }
  const run = async (action: ReplyAction, healthWorkspace = vi.fn(async () => false)) => ({
    result: await planReply(ctx, { action, context, text: 'Here', allow, healthWorkspace }), healthWorkspace,
  })

  it('reads the chosen message again: an edit is used, a removed or broken one is not sent', async () => {
    h.rows = [saved({ body: 'New words' })]
    expect((await run({ type: 'asset', id: 'A1' })).result).toMatchObject({ payload: { body: 'New words' } })
    h.rows = []
    expect((await run({ type: 'asset', id: 'A1' })).result).toBeNull()
    h.rows = [saved({}, 'text')]
    expect((await run({ type: 'asset', id: 'A1' })).result).toBeNull()
    expect(assetText({ type: 'asset', id: 'A1' }, context)).toBe(payload.body)
    expect(assetText({ type: 'asset', id: 'A2' }, context)).toBe('')
  })
  it('does not send a template that got a named value after the prompt was built, and never its raw text', async () => {
    const offered: RichContext = { channel: 'whatsapp', agentId: REF, assets: [{ ...template(), id: 'A1' }] }
    h.rows = [template({ body_text: 'Hi {{customer_name}}' })]
    const action: ReplyAction = { type: 'asset', id: 'A1' }
    expect(await planReply(ctx, { action, context: offered, text: 'Here', allow, healthWorkspace: async () => false })).toBeNull()
    const context = await loadRichContext(ctx, { id: REF, rich_replies: true }, 'whatsapp')
    expect(context?.assets).toEqual([])
    expect(assetText(action, context)).toBe('')
  })
  it('makes no query for an id that was never offered, and never throws', async () => {
    expect((await run({ type: 'asset', id: 'A2' })).result).toBeNull()
    expect(h.withTenant).not.toHaveBeenCalled()
    h.withTenant.mockRejectedValue(new Error('down'))
    expect((await run({ type: 'asset', id: 'A1' })).result).toBeNull()
  })
  it('asks whether this is a health workspace only for labels the guards cannot read', async () => {
    expect((await run({ type: 'buttons', options: ['Yes'] })).healthWorkspace).not.toHaveBeenCalled()
    const thai = await run({ type: 'buttons', options: ['ใช่ครับผม'] }, vi.fn(async () => true))
    expect(thai.healthWorkspace).toHaveBeenCalledTimes(1)
    expect(thai.result).toBeNull()
  })
})

describe('the allowed list', () => {
  const entry = { kind: 'template', ref_id: REF, when_to_use: '  a \n b ' }
  it('checks the body strictly', () => {
    expect(parseAssetsInput({ assets: [entry] })).toEqual({ assets: [{ ...entry, when_to_use: 'a b' }] })
    for (const bad of [null, {}, { assets: [entry, entry] }, { assets: [{ ...entry, kind: 'flow' }] }, { assets: [{ ...entry, ref_id: 'x' }] }, { assets: [{ ...entry, name: 'x' }] },
      { assets: [{ ...entry, when_to_use: 'x'.repeat(201) }] }, { assets: [], account_id: REF },
      { assets: Array.from({ length: 11 }, (_, i) => ({ ...entry, ref_id: REF.slice(0, -2) + String(i + 10) })) }]) {
      expect(() => parseAssetsInput(bad), JSON.stringify(bad)).toThrow(AgentError)
    }
  })
  it('refuses a writer below admin and a bad id before any query', async () => {
    await expect(replaceAgentAssets({ ...ctx, role: 'agent' }, REF, { assets: [] })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(listAgentAssets(ctx, 'nope')).rejects.toMatchObject({ code: 'not_found' })
    expect(h.withTenant).not.toHaveBeenCalled()
  })
})

describe('files and product photos (v1.5-e)', () => {
  const file = (over: object = {}, kind: 'media' | 'document' = 'document', title = 'brochure.pdf') => ({
    kind, ref_id: REF, title, when_to_use: '', data: { content_type: 'application/pdf', bucket: 'chat-media', object_key: 'account-x/library/secret-key.pdf', deleted: false, in_library: true, ...over },
  }) satisfies StoredAsset & { when_to_use: string }
  const photo = { id: 'P1', name: 'Cotton Kurta', productId: REF, mediaId: REF, link: '/api/media/object?bucket=chat-media&key=kurta.jpg' }
  beforeEach(() => { vi.stubEnv('AI_MEDIA_REPLIES_ENABLED', 'true'); h.photoLive.mockReset().mockResolvedValue(true) })

  it.each([
    ['image/jpeg', null], ['image/png', null], ['application/pdf', null], ['text/plain; charset=utf-8', null],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', null],
    ['image/webp', 'unsupported_file'], ['image/gif', 'unsupported_file'], ['video/mp4', 'unsupported_file'], ['audio/ogg', 'unsupported_file'],
  ])('%s: %s', (content_type, problem) => { expect(assetProblem(file({ content_type }))).toBe(problem) })
  it('a deleted or unknown file is missing', () => {
    expect(assetProblem(file({ deleted: true }))).toBe('file_missing')
    expect(assetProblem({ ...file(), data: null })).toBe('file_missing')
  })

  it('carries the answer as the caption, up to 1024 characters; a longer one goes as text', () => {
    const document = plan({ type: 'asset', id: 'A1' }, { asset: file() })
    expect(document).toMatchObject({ kind: 'file', mediaKind: 'document', filename: 'brochure.pdf', text: 'Which one?', options: [], visible: 'Which one?\n[File: brochure.pdf]', asset: { kind: 'document' } })
    expect(document).toMatchObject({ link: '/api/media/object?bucket=chat-media&key=account-x%2Flibrary%2Fsecret-key.pdf' })
    const picture = plan({ type: 'asset', id: 'A1' }, { asset: file({ content_type: 'image/png' }, 'media', 'shop.png') })
    expect(picture).toMatchObject({ mediaKind: 'image', visible: 'Which one?\n[Photo: shop.png]' })
    expect(picture).not.toHaveProperty('filename')
    for (const [n, sent] of [[1, true], [1024, true], [1025, false]] as const) {
      expect(plan({ type: 'asset', id: 'A1' }, { asset: file(), text: 'x'.repeat(n) }) !== null).toBe(sent)
      expect(plan({ type: 'photo', id: 'P1' }, { photo, text: 'x'.repeat(n) }) !== null).toBe(sent)
    }
  })
  it('sends nothing for a missing file or photo, on Instagram, or with the switch off', () => {
    expect(plan({ type: 'asset', id: 'A1' }, { asset: file({ deleted: true }) })).toBeNull()
    expect(plan({ type: 'photo', id: 'P1' })).toBeNull()
    expect(plan({ type: 'photo', id: 'P1' }, { photo, channel: 'instagram' })).toBeNull()
    expect(plan({ type: 'asset', id: 'A1' }, { asset: file(), channel: 'instagram' })).toBeNull()
    vi.stubEnv('AI_MEDIA_REPLIES_ENABLED', '')
    expect(plan({ type: 'photo', id: 'P1' }, { photo })).toBeNull()
    expect(plan({ type: 'asset', id: 'A1' }, { asset: file() })).toBeNull()
  })
  it('checks the photo again right before the send, and only an offered one', async () => {
    const context: RichContext = { channel: 'whatsapp', agentId: REF, assets: [], media: true, photos: [photo] }
    const run = (id: string) => planReply(ctx, { action: { type: 'photo', id }, context, text: 'Here', allow, healthWorkspace: async () => false })
    expect(await run('P1')).toMatchObject({ kind: 'file', mediaKind: 'image', link: photo.link, asset: { name: 'Cotton Kurta' } })
    expect(await run('P2')).toBeNull()
    expect(h.photoLive).toHaveBeenCalledTimes(1)
    h.photoLive.mockResolvedValue(false)
    expect(await run('P1')).toBeNull()
    h.photoLive.mockRejectedValue(new Error('down'))
    expect(await run('P1')).toBeNull()
    expect(assetText({ type: 'photo', id: 'P1' }, context)).toBe('Cotton Kurta')
    expect(assetText({ type: 'photo', id: 'P2' }, context)).toBe('')
  })
  it('uses the file name without its ending when the model wrote only the block, and no address reaches the prompt', () => {
    const context: RichContext = { channel: 'whatsapp', agentId: REF, assets: [{ ...file(), id: 'A1' }], media: true, photos: [photo] }
    expect(assetText({ type: 'asset', id: 'A1' }, context)).toBe('brochure')
    const section = richPromptSection(context)
    expect(section).toContain('A1 (document) "brochure.pdf"')
    expect(section).toContain('P1 (product photo) "Cotton Kurta"')
    expect(section).not.toMatch(/secret-key|api\/media|kurta\.jpg/)
  })
  it('accepts the two file kinds only while the switch is on', () => {
    const body = { assets: [{ kind: 'document', ref_id: REF, when_to_use: '' }, { kind: 'media', ref_id: REF.replace(/3$/, '4'), when_to_use: '' }] }
    expect(parseAssetsInput(body).assets).toHaveLength(2)
    vi.stubEnv('AI_MEDIA_REPLIES_ENABLED', '')
    expect(() => parseAssetsInput(body)).toThrow(AgentError)
  })
})

describe('[v1.5-i] website chat', () => {
  beforeEach(() => {
    vi.stubEnv('AI_MEDIA_REPLIES_ENABLED', 'true')
    vi.stubEnv('AI_SELLING_ENABLED', 'true')
    vi.stubEnv('AI_ORDER_TAKING_ENABLED', 'true')
  })
  const photo = { id: 'P1', name: 'Tee', productId: 'p1', mediaId: 'm1', link: '/x' }
  it('turns buttons or a short list into chips; too many or too long gives plain text', () => {
    expect(plan({ type: 'buttons', options: ['Yes', 'No'] }, { channel: 'webchat' })).toMatchObject({
      kind: 'webchat', titles: ['Yes', 'No'], asset: null, text: 'Which one?', visible: 'Which one?\n\nOptions: Yes, No',
    })
    const rows = (n: number, title = 'Row') => ({ type: 'list' as const, button: 'Go', options: Array.from({ length: n }, (_, i) => ({ title: `${title} ${i}` })) })
    expect(plan(rows(4), { channel: 'webchat' })).toMatchObject({ kind: 'webchat', titles: ['Row 0', 'Row 1', 'Row 2', 'Row 3'] })
    expect(plan(rows(5), { channel: 'webchat' })).toBeNull()
    expect(plan(rows(1, 'x'.repeat(38)), { channel: 'webchat' })).toMatchObject({ kind: 'webchat' })
    expect(plan(rows(1, 'x'.repeat(39)), { channel: 'webchat' })).toBeNull()
    // The same output guards as every other label.
    expect(plan({ type: 'buttons', options: ['Yes', 'evil.example/pay'] }, { channel: 'webchat' })).toBeNull()
  })
  it('never plans a message of the list, a file or a photo', () => {
    expect(plan({ type: 'asset', id: 'A1' }, { channel: 'webchat', asset: saved() })).toBeNull()
    expect(plan({ type: 'asset', id: 'A1' }, { channel: 'webchat', asset: template() })).toBeNull()
    expect(plan({ type: 'photo', id: 'P1' }, { channel: 'webchat', photo })).toBeNull()
  })
  it('has no messages, files, photos, selling or order taking, and reads nothing', async () => {
    h.rows = [saved()]
    const context = await loadRichContext(ctx, { id: REF, rich_replies: true, selling: true, order_max_minor: 1000 }, 'webchat')
    expect(context).toEqual({ channel: 'webchat', agentId: REF, assets: [] })
    expect(h.withTenant).not.toHaveBeenCalled()
    vi.stubEnv('AI_RICH_REPLIES_ENABLED', '')
    expect(await loadRichContext(ctx, { id: REF, rich_replies: true }, 'webchat')).toBeNull()
  })
  it('teaches buttons only, with no template, file or product wording', () => {
    const section = richPromptSection({ channel: 'webchat', agentId: REF, assets: [] })
    expect(section).toContain('"type":"buttons"')
    expect(section).not.toMatch(/"type":"(list|asset|photo|products|cart_link|payment_link)"/)
    expect(section).not.toMatch(/template|file|product/i)
  })
})
