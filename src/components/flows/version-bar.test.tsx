import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  editor: {} as Record<string, unknown>,
  fetch: vi.fn(async () => new Response('{}', { status: 500 })),
  effects: [] as Array<{ run: () => void; deps: unknown[] | undefined }>,
}))
// Static rendering never runs effects; record them so a test can check what re-runs them.
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  const useEffect = (run: () => void, deps?: unknown[]) => { h.effects.push({ run, deps }) }
  return { ...actual, default: { ...actual, useEffect }, useEffect }
})
vi.mock('./flow-editor-state', () => ({ useFlowEditor: () => h.editor }))
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

import { canRevert, revertedState, totalActiveRuns, versionMenu, VersionBar } from './version-bar'
import type { BuilderState } from './flow-editor-state'

const editor = (over: Record<string, unknown> = {}) => ({
  flow: { id: 'flow-1' },
  state: { status: 'active' },
  dirty: false,
  canActivate: true,
  channelScope: 'whatsapp',
  setState: vi.fn(),
  revealNextIssue: vi.fn(() => false),
  publish: vi.fn(async () => true),
  ...over,
})
const buttons = (html: string) => [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)]
  .map(([, attrs, body]) => ({ disabled: /\bdisabled=""/.test(attrs), text: body.replace(/<[^>]+>/g, '') }))

describe('flow version bar', () => {
  beforeEach(() => { h.effects = []; h.fetch.mockClear() })

  it('disables Pause and Archive while there are unsaved edits (they reload the editor)', () => {
    const base = { status: 'active' as const, busy: false, versionCount: 1, revertable: false }
    const dirty = versionMenu({ ...base, dirty: true })
    expect(dirty.pause).toEqual({ shown: true, disabled: true })
    expect(dirty.archive).toEqual({ shown: true, disabled: true })
    const clean = versionMenu({ ...base, dirty: false })
    expect(clean.pause.disabled).toBe(false)
    expect(clean.archive.disabled).toBe(false)
    // Pause only for a live flow, Archive never twice, Versions once there is one.
    expect(versionMenu({ ...base, dirty: false, status: 'draft' }).pause.shown).toBe(false)
    expect(versionMenu({ ...base, dirty: false, status: 'archived' }).archive.shown).toBe(false)
    expect(versionMenu({ ...base, dirty: false, versionCount: 0 }).versions.disabled).toBe(true)
  })

  it('keeps Set live pressable on a flow with errors, so it can show what to fix', () => {
    h.editor = editor({ canActivate: false, state: { status: 'draft' } })
    const setLive = buttons(renderToStaticMarkup(<VersionBar />)).find((b) => b.text === 'publish')
    expect(setLive?.disabled).toBe(false)
  })

  it('offers Revert only for a live flow whose draft differs, and not on Instagram', () => {
    const live = { published_version: { id: 'v1', version: 1 }, has_unpublished_changes: true }
    expect(canRevert(live, 'whatsapp')).toBe(true)
    expect(canRevert({ ...live, has_unpublished_changes: false }, 'whatsapp')).toBe(false)
    expect(canRevert({ ...live, published_version: null }, 'whatsapp')).toBe(false)
    expect(canRevert(live, 'instagram')).toBe(false)
    expect(canRevert(null, 'whatsapp')).toBe(false)
  })

  it('reverts the trigger, first step and steps to the live version and keeps the name', () => {
    const state = {
      name: 'Welcome', description: 'd', trigger_type: 'keyword', trigger_config: { keywords: ['new'] }, entry_node_id: 'b',
      status: 'active', fallback_policy: { on_timeout_hours: 24 }, test_numbers: [], nodes: [{ node_key: 'b', node_type: 'end', config: {} }],
    } as unknown as BuilderState
    const next = revertedState(state, {
      id: 'v1', version: 1, entry_node_id: 'a', trigger_type: 'first_inbound_message', trigger_config: {},
      nodes: [{ node_key: 'a', node_type: 'send_message', config: { text: 'Hi' }, position_x: 10, position_y: 20 }],
    })
    expect(next.name).toBe('Welcome')
    expect(next.trigger_type).toBe('first_inbound_message')
    expect(next.entry_node_id).toBe('a')
    expect(next.nodes).toEqual([{ node_key: 'a', node_type: 'send_message', config: { text: 'Hi' }, position_x: 10, position_y: 20 }])
    expect(next.fallback_policy).toBe(state.fallback_policy)
  })

  it("brings back the live version's entry limit, or its absence (A05)", () => {
    const state = { nodes: [], fallback_policy: { on_timeout_hours: 24, entry_limit: 'once_ever' } } as unknown as BuilderState
    const back = (fallback_policy: Record<string, unknown>) => revertedState(state, {
      id: 'v1', version: 1, entry_node_id: 'a', trigger_type: 'manual', trigger_config: {}, nodes: [], fallback_policy,
    }).fallback_policy
    expect(back({ on_timeout_hours: 24, entry_limit: 48 }).entry_limit).toBe(48)
    expect('entry_limit' in back({ on_timeout_hours: 24 })).toBe(false)
  })

  it('refetches the publish state when the shared status changes (header Activate)', () => {
    h.editor = editor({ state: { status: 'paused' } })
    renderToStaticMarkup(<VersionBar />)
    const refetch = h.effects.find((e) => e.deps?.includes('paused'))
    expect(refetch).toBeDefined()
    refetch!.run()
    expect(h.fetch).toHaveBeenCalledWith('/api/flows/flow-1/versions')
  })

  it('counts every run of the flow in progress, including runs on no version', () => {
    const versions = [{ id: 'v1', version: 1, published_at: '', published_by_name: null, node_count: 2, active_runs: 1 }]
    expect(totalActiveRuns({ versions, active_runs: 3 })).toBe(3)
    expect(totalActiveRuns({ versions: [], active_runs: 2 })).toBe(2)
    expect(totalActiveRuns({ versions })).toBe(1)
    expect(totalActiveRuns(null)).toBe(0)
  })
})
