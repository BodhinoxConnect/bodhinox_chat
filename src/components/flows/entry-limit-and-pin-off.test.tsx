// A05 with its switches off: Set live still leads to a wrong stored entry limit, and a map pin cannot be duplicated.
import React, { useState, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ editor: {} as Record<string, unknown>, later: {} as Record<string, unknown>, reads: 0 }))
vi.mock('next-intl', () => {
  const t = Object.assign((key: string) => key, { rich: (key: string) => key, has: () => true })
  return { useTranslations: () => t, useLocale: () => 'en' }
})
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/', useSearchParams: () => new URLSearchParams() }))
vi.mock('./flow-editor-state', async (original) => {
  const read = () => (h.reads++ === 0 ? h.editor : { ...h.editor, ...h.later })
  return { ...(await original<typeof import('./flow-editor-state')>()), useFlowEditor: read, useOptionalFlowEditor: read }
})
vi.mock('@/lib/auth/client', async (original) => ({
  ...(await original<typeof import('@/lib/auth/client')>()),
  authFetch: vi.fn(async () => new Response('{}', { status: 503 })),
}))
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: undefined }) }))
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }))
vi.mock('@/components/settings/numbers/use-whatsapp-numbers', () => ({ useWhatsAppNumbers: () => ({ numbers: [] }), numberLabel: () => '' }))
vi.mock('./dry-run-panel', () => ({ DryRunPanel: () => null }))
// Panels and menus open in a portal, which static markup leaves out: show what is inside in place.
vi.mock('@/components/ui/sheet', () => {
  const Inside = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  return { Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null), SheetContent: Inside, SheetHeader: Inside, SheetTitle: Inside, SheetDescription: Inside }
})
vi.mock('@/components/ui/dropdown-menu', async (original) => {
  const Inside = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  return Object.fromEntries(Object.keys(await original<object>()).map((name) => [name, Inside]))
})

import { FlowBuilder } from './flow-builder'
import { FlowSettings } from './flow-settings'
import { EditorHeader } from './header'

const editor = (over: Record<string, unknown> = {}) => ({
  flow: { id: 'flow-1', status: 'draft' }, section: 'whatsapp', channelScope: 'whatsapp', dirty: false, issues: [], triggerIssues: [], nodeIssues: () => [],
  state: { name: 'Welcome', description: '', status: 'draft', trigger_type: 'keyword', trigger_config: {}, extra_triggers: [], fallback_policy: {}, nodes: [], entry_node_id: null },
  history: {}, saveStatus: { kind: 'idle' }, conflict: false, reveal: null, flashKey: null, flashSeq: 0, triggerNumber: null,
  nodeTypes: [], triggerTypes: [], extraSteps: false, entryLimit: false, setState: vi.fn(), ...over,
})
beforeEach(() => { h.reads = 0; h.later = {} })

/** Renders the screen twice with its state kept, so a reveal or a flash arrives after it opened (there is no DOM here). */
function Twice({ screen }: { screen: () => ReactElement }) {
  const [again, setAgain] = useState(false)
  if (!again) setAgain(true)
  return screen()
}

it('Set live opens Settings at a wrong stored limit, also with the limit switch off', () => {
  const field = 'fallback_policy.entry_limit'
  const base = editor()
  h.editor = { ...base, state: { ...base.state, fallback_policy: { entry_limit: 0.5 } }, issues: [{ severity: 'error', scope: 'flow', field, message: 'Wrong limit' }] }
  const html = () => { h.reads = 0; return renderToStaticMarkup(<Twice screen={() => EditorHeader({ settingsPanel: <FlowSettings /> })} />) }
  expect(html()).not.toContain('sectionEntry')
  h.later = { reveal: { target: 'flow', field, seq: 1 } }
  expect(html()).toContain('id="flow-entry-error"')
})

it.each([
  ['send_location', false, false],
  ['send_location', true, true],
  ['send_message', false, true],
])('Duplicate on %s with the extra steps switch %s: %s', (node_type, extraSteps, offered) => {
  const base = editor({ extraSteps })
  h.editor = { ...base, state: { ...base.state, entry_node_id: 'n1', nodes: [{ node_key: 'n1', node_type, config: {} }] } }
  h.later = { flashKey: 'n1', flashSeq: 1 }
  const html = renderToStaticMarkup(<Twice screen={() => FlowBuilder()} />)
  expect(html).toContain('data-testid="step-editor"')
  expect(html.includes('duplicateStep')).toBe(offered)
})
