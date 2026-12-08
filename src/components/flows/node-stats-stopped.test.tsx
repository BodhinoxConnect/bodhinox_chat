// P3 row 9: the per-step "Stopped" count on the canvas card. Kept apart from
// canvas-extras.test.ts so the flow-editor port can replace that file whole.
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }))

import { NodeStatsLine, parseNodeStats } from './canvas-extras'

describe('node stats: stopped', () => {
  it('reads stopped only when above zero, from either response shape', () => {
    expect(parseNodeStats({ stats: { wait: { waiting: 1, passed: 2, stopped: 3 } } })).toEqual({ wait: { waiting: 1, passed: 2, stopped: 3 } })
    expect(parseNodeStats({ nodes: [{ node_key: 'wait', waiting: 0, passed: 1, stopped: 0 }] })).toEqual({ wait: { waiting: 0, passed: 1 } })
    expect(parseNodeStats({ stats: { wait: { waiting: 0, passed: 0, stopped: -4 } } })).toEqual({ wait: { waiting: 0, passed: 0 } })
    expect(parseNodeStats({ stats: { wait: { waiting: 0, passed: 0, stopped: 'x' } } })).toEqual({ wait: { waiting: 0, passed: 0 } })
  })

  it('shows Stopped next to Waiting and Passed only when a run stopped there', () => {
    const withStops = renderToStaticMarkup(<NodeStatsLine stat={{ waiting: 1, passed: 2, stopped: 3 }} />)
    expect(withStops).toContain('data-testid="node-stats-stopped"')
    expect(withStops).toMatch(/stopped.*3/)
    const without = renderToStaticMarkup(<NodeStatsLine stat={{ waiting: 1, passed: 2 }} />)
    expect(without).not.toContain('node-stats-stopped')
    expect(without).toContain('passed')
  })
})
