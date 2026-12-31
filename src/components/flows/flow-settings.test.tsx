import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  editor: {} as Record<string, unknown>,
  numbers: [] as { id: string; display_phone_number: string; is_default: boolean }[],
  fetch: vi.fn(),
}))
vi.mock('./flow-editor-state', () => ({ useFlowEditor: () => h.editor }))
vi.mock('@/components/settings/numbers/use-whatsapp-numbers', () => ({
  useWhatsAppNumbers: () => ({ numbers: h.numbers, loading: false, reload: vi.fn() }),
  numberLabel: (n: { display_phone_number: string }) => n.display_phone_number,
}))
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }))
vi.mock('@/lib/storage/upload-media', () => ({ uploadAccountMedia: vi.fn() }))
vi.mock('./forms/node-config-form', () => ({ FLOW_MEDIA_BUCKET: 'flow-media', MEDIA_ACCEPT: { image: 'image/*', video: 'video/*' } }))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

import { entryLimitHours, FlowSettings, parseTestUsernames, persistTriggerNumber, TestModeFields } from './flow-settings'

const editor = (triggerNumber: string | null, channelScope = 'whatsapp', status = 'active') => ({
  // The loaded row still says "every number"; the editor holds what was saved since.
  flow: { id: 'flow-1', whatsapp_config_id: null },
  channelScope,
  state: { fallback_policy: { on_unknown_reply: 'reprompt' }, test_numbers: [], test_usernames: ['shop.owner'], status },
  setState: vi.fn(),
  triggerNumber,
  setTriggerNumber: vi.fn(),
})

describe('flow trigger number', () => {
  beforeEach(() => { h.fetch.mockReset() })

  it('reopening Settings shows the number saved in the editor, not the loaded row', () => {
    h.numbers = [{ id: 'num-b', display_phone_number: '+1 555 0102', is_default: true }]
    h.editor = editor('num-b')
    const html = renderToStaticMarkup(<FlowSettings />)
    // One-number workspace: the picker still shows because a number is set.
    expect(html).toContain('id="flow-trigger-number"')
    // The number menu (the shared Select) shows the saved number's label, not "every number".
    expect(html).toContain('+1 555 0102')
  })

  it('hides the picker in a one-number workspace when the flow listens on every number', () => {
    h.numbers = [{ id: 'num-b', display_phone_number: '+1 555 0102', is_default: true }]
    h.editor = editor(null)
    expect(renderToStaticMarkup(<FlowSettings />)).not.toContain('flow-trigger-number')
  })

  it('offers a Messenger flow no WhatsApp number, and only the files Messenger takes', () => {
    h.numbers = ['a', 'b'].map((id) => ({ id, display_phone_number: id, is_default: false }))
    h.editor = editor(null, 'messenger')
    const html = renderToStaticMarkup(<FlowSettings />)
    expect(html).not.toContain('flow-trigger-number')
    expect(html).toContain('accept="image/png,image/jpeg,image/gif"')
    expect(html).toContain('accept="video/mp4"')
    h.editor = editor(null)
    expect(renderToStaticMarkup(<FlowSettings />)).toContain('flow-trigger-number')
    expect(renderToStaticMarkup(<FlowSettings />)).toContain('accept="image/*"')
  })

  it('keeps the saved number in editor state after a successful save', async () => {
    h.fetch.mockResolvedValue({ ok: true })
    const set = vi.fn()
    expect(await persistTriggerNumber('flow-1', null, 'num-b', set)).toBe(true)
    expect(set.mock.calls).toEqual([['num-b']])
    expect(h.fetch).toHaveBeenCalledWith('/api/flows/flow-1/number', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ whatsapp_config_id: 'num-b' }),
    }))
  })

  it('puts the previous number back when the save is refused or fails', async () => {
    const set = vi.fn()
    h.fetch.mockResolvedValueOnce({ ok: false })
    expect(await persistTriggerNumber('flow-1', 'num-a', 'num-b', set)).toBe(false)
    h.fetch.mockRejectedValueOnce(new Error('offline'))
    expect(await persistTriggerNumber('flow-1', 'num-a', null, set)).toBe(false)
    expect(set.mock.calls).toEqual([['num-b'], ['num-a'], [null], ['num-a']])
  })
})

describe('how often one person may enter (A05)', () => {
  const html = (entry_limit?: unknown, over: Record<string, unknown> = { entryLimit: true }) => {
    const base = editor(null)
    h.numbers = []
    h.editor = { ...base, state: { ...base.state, fallback_policy: { ...base.state.fallback_policy, ...(entry_limit === undefined ? {} : { entry_limit }) } }, ...over }
    return renderToStaticMarkup(<FlowSettings />)
  }

  it('shows only while the server offers it', () => {
    expect(html(48, {})).not.toContain('sectionEntry')
    expect(html()).toContain('sectionEntry')
    expect(html()).toContain('entryHelp')
  })

  it('shows whole days as days, other times as hours, and no number without a waiting time', () => {
    expect(html(48)).toMatch(/max="365"[^>]*value="2"/)
    expect(html(36)).toMatch(/max="8760"[^>]*value="36"/)
    expect(html('once_ever')).not.toContain('entryTime')
    expect(html()).not.toContain('entryTime')
  })

  it('says at the field that a stored limit is wrong', () => {
    const wrong = html(0.5, { entryLimit: true, issues: [{ severity: 'error', scope: 'flow', field: 'fallback_policy.entry_limit', message: 'Wrong limit' }] })
    expect(wrong).toContain('id="flow-entry-error"')
    expect(wrong).toContain('Wrong limit')
    expect(wrong).toMatch(/aria-invalid="true" aria-describedby="flow-entry-error flow-entry-help"/)
  })

  it('writes whole hours from 1 to 365 days only', () => {
    expect(entryLimitHours(2, 'days')).toBe(48)
    expect(entryLimitHours(1.4, 'hours')).toBe(1)
    expect(entryLimitHours(0, 'hours')).toBe(1)
    expect(entryLimitHours(400, 'days')).toBe(8760)
    expect(entryLimitHours(99999, 'hours')).toBe(8760)
  })
})

describe('test usernames (Stage 5)', () => {
  it('Settings leaves test mode to its own dialog', () => {
    h.numbers = []
    h.editor = editor(null, 'whatsapp', 'draft')
    expect(renderToStaticMarkup(<FlowSettings />)).not.toContain('id="test-numbers"')
  })

  it('reads lowercase usernames without @, de-duplicated, at most three', () => {
    expect(parseTestUsernames('@Shop.Owner, shop.owner  second_one\nthird, fourth')).toEqual({
      list: ['shop.owner', 'second_one', 'third'], invalid: [], tooMany: true,
    })
    expect(parseTestUsernames('good, not-valid!, @')).toEqual({ list: ['good'], invalid: ['not-valid!'], tooMany: false })
  })

  it('an Instagram draft shows test usernames in place of test numbers', () => {
    h.numbers = []
    h.editor = editor(null, 'instagram', 'draft')
    const html = renderToStaticMarkup(<TestModeFields />)
    expect(html).toContain('id="test-usernames"')
    expect(html).toContain('value="shop.owner"')
    expect(html).not.toContain('id="test-numbers"')
  })

  it('a WhatsApp draft keeps its test numbers', () => {
    h.numbers = []
    h.editor = editor(null, 'whatsapp', 'draft')
    const html = renderToStaticMarkup(<TestModeFields />)
    expect(html).toContain('id="test-numbers"')
    expect(html).not.toContain('id="test-usernames"')
  })
})
