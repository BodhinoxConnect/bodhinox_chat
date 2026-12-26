// A05: typing in the entry limit, one change after another. There is no DOM in these tests, so useState keeps its
// values between static renders and the number field's own onChange is called as the browser would.
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  slots: [] as unknown[],
  at: 0,
  policy: {} as Record<string, unknown>,
  entryLimit: true,
  number: null as null | { value: unknown; max: number; onChange: (e: unknown) => void; onBlur: () => void },
}))
vi.mock('react', async (original) => {
  const actual = await original<typeof import('react')>()
  const useState = (initial: unknown) => {
    const slot = h.at++
    if (!(slot in h.slots)) h.slots[slot] = typeof initial === 'function' ? initial() : initial
    return [h.slots[slot], (next: unknown) => { h.slots[slot] = typeof next === 'function' ? next(h.slots[slot]) : next }]
  }
  return { ...actual, default: { ...actual, useState }, useState }
})
vi.mock('./flow-editor-state', async () => {
  const { validEntryLimit } = await import('@/lib/flows/fallback')
  return {
    useFlowEditor: () => ({
      flow: { id: 'flow-1' }, triggerNumber: null, setTriggerNumber: vi.fn(), entryLimit: h.entryLimit,
      state: { fallback_policy: h.policy, description: '' },
      setState: (change: (s: { fallback_policy: Record<string, unknown> }) => { fallback_policy: Record<string, unknown> }) => {
        h.policy = change({ fallback_policy: h.policy }).fallback_policy
      },
      issues: validEntryLimit(h.policy.entry_limit) ? [] : [{ severity: 'error', scope: 'flow', field: 'fallback_policy.entry_limit', message: 'Wrong limit' }],
    }),
  }
})
vi.mock('@/components/ui/input', () => ({ Input: (props: NonNullable<typeof h.number>) => { h.number = props; return null } }))
vi.mock('@/components/settings/numbers/use-whatsapp-numbers', () => ({ useWhatsAppNumbers: () => ({ numbers: [] }), numberLabel: () => '' }))
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }))
vi.mock('@/lib/storage/upload-media', () => ({ uploadAccountMedia: vi.fn() }))
vi.mock('./forms/node-config-form', () => ({ FLOW_MEDIA_BUCKET: 'flow-media', MEDIA_ACCEPT: { image: 'image/*', video: 'video/*' } }))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

import { FlowSettings } from './flow-settings'

const render = () => { h.at = 0; h.number = null; return renderToStaticMarkup(<FlowSettings />) }
const open = (entry_limit: unknown, entryLimit = true) => { h.slots = []; h.policy = { entry_limit }; h.entryLimit = entryLimit; return render() }
const change = (value: string) => { h.number!.onChange({ target: { value } }); return render() }
beforeEach(() => { h.slots = [] })

it.each([
  ['typing 240 over 5 hours', 5, ['', '2', '24', '240'], 240],
  ['typing 48 over 5 hours', 5, ['', '4', '48'], 48],
  ['arrow up from 23 hours', 23, ['24', '25'], 25],
])('keeps hours as hours: %s', (_name, stored, values, saved) => {
  open(stored)
  for (const value of values) {
    change(value)
    expect(h.number).toMatchObject({ value, max: 8760 })
  }
  expect(h.policy.entry_limit).toBe(saved)
  h.number!.onBlur()
  render()
  expect(h.number).toMatchObject({ value: saved, max: 8760 })
})

it('keeps days as days', () => {
  open(48)
  for (const value of ['', '1', '10']) change(value)
  expect(h.number!.max).toBe(365)
  expect(h.policy.entry_limit).toBe(240)
})

it('with the switch off, shows a wrong stored limit and keeps the field while it is corrected', () => {
  expect(open(48, false)).not.toContain('sectionEntry')
  expect(open(0.5, false)).toContain('Wrong limit')
  const html = change('2')
  expect(html).toContain('sectionEntry')
  expect(html).not.toContain('Wrong limit')
  change('20')
  expect(h.policy.entry_limit).toBe(480)
})
