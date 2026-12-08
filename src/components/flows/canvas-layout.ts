import { outgoingSlots } from '@/lib/flows/edges'
import type { BuilderNode } from './shared'

export function canvasNodeDimensions(node: Pick<BuilderNode, 'node_type' | 'config'>, measured?: { width?: number; height?: number }) {
  // Matches FlowNodeCard: a node with several ports lists one row per port.
  const all = outgoingSlots(node as BuilderNode).length
  const slots = ['send_buttons', 'send_list', 'condition'].includes(node.node_type) || all > 1 ? all : 0
  return { width: measured?.width || 280, height: measured?.height || 180 + slots * 42 }
}

/**
 * Dagre knows nothing about ports, so a step's buttons can lead to children stacked in any order and
 * their lines cross. After a layout, the children a step alone leads to that share one column are
 * restacked top to bottom in the order of the step's outputs (button 1 on top), so lines run straight.
 */
export function orderChildrenBySlot(
  positions: Map<string, { x: number; y: number }>,
  nodes: BuilderNode[],
  edges: Array<{ source: string; target: string; sourceHandle?: string | null }>,
  gap = 70,
  heightOf?: (key: string) => number | undefined,
): Map<string, { x: number; y: number }> {
  const out = new Map(positions)
  const parents = new Map<string, Set<string>>()
  for (const e of edges) {
    if (!parents.has(e.target)) parents.set(e.target, new Set())
    parents.get(e.target)!.add(e.source)
  }
  const byKey = new Map(nodes.map(n => [n.node_key, n]))
  for (const node of nodes) {
    const slots = outgoingSlots(node).map(s => s.id)
    if (slots.length < 2) continue
    const kids: Array<{ key: string; slot: number }> = []
    for (const e of edges) {
      if (e.source !== node.node_key || kids.some(k => k.key === e.target)) continue
      if (parents.get(e.target)?.size !== 1 || !out.has(e.target) || !byKey.has(e.target)) continue
      kids.push({ key: e.target, slot: slots.indexOf(e.sourceHandle ?? '') })
    }
    // Only children in one column are restacked; others are left where dagre put them.
    const columns = new Map<number, Array<{ key: string; slot: number }>>()
    for (const kid of kids) {
      const x = Math.round(out.get(kid.key)!.x)
      columns.set(x, [...(columns.get(x) ?? []), kid])
    }
    for (const column of columns.values()) {
      if (column.length < 2) continue
      let y = Math.min(...column.map(k => out.get(k.key)!.y))
      for (const kid of [...column].sort((a, b) => a.slot - b.slot)) {
        const at = out.get(kid.key)!
        out.set(kid.key, { x: at.x, y })
        y += (heightOf?.(kid.key) ?? canvasNodeDimensions(byKey.get(kid.key)!).height) + gap
      }
    }
  }
  return out
}
