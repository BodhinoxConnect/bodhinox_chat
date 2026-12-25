// Undoing an added trigger leaves its number selected with no trigger behind it. On a phone that must not count as an open sheet.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ triggers: [] as unknown[], editor: {} as Record<string, unknown>, t: (key: string) => key }));
vi.mock('next-intl', () => ({ useTranslations: () => h.t, useLocale: () => 'en' }));
vi.mock('./flow-editor-state', async (importOriginal) => ({ ...(await importOriginal<object>()), useFlowEditor: () => h.editor }));
vi.mock('./triggers/trigger-stack', async (importOriginal) => ({ ...(await importOriginal<object>()), stackTriggers: () => h.triggers }));

import { FlowCanvas } from './flow-canvas';

const trigger = { trigger_type: 'keyword', config: { keywords: ['hi'] } };

/** The phone canvas with trigger 0 selected; `triggers` is what the flow has by then. */
function render(triggers: unknown[]) {
  h.triggers = triggers;
  let reads = 0;
  h.editor = {
    flow: { id: 'f1', name: 'Flow', status: 'draft', execution_count: 0 },
    state: { nodes: [], entry_node_id: null, canvas_notes: [], trigger_type: 'keyword', trigger_config: {}, extra_triggers: [] },
    setState: vi.fn(), addNode: vi.fn(), updateNodeConfig: vi.fn(), updateNodePosition: vi.fn(), updateNodePositions: vi.fn(), removeNode: vi.fn(),
    flashKey: null, channelScope: 'instagram', nodeTypes: [], triggerTypes: ['keyword'], issues: [],
    // A new number after the first read is how the editor asks the canvas to open the trigger.
    reveal: { target: 'trigger', get seq() { return reads++ ? 1 : 0; } },
  };
  return renderToStaticMarkup(<FlowCanvas phone />);
}
const classOf = (html: string, mark: string) => / class="([^"]*)"/.exec(html.match(new RegExp(`<[^>]*${mark}[^>]*>`))![0])![1].split(' ');

describe('phone canvas tools', () => {
  it('are put away while a trigger is open', () => {
    const html = render([trigger]);
    expect(html).toContain('data-panel="open"');
    expect(classOf(html, 'data-canvas-toolbar')).toContain('hidden');
  });

  it('come back when the open trigger is undone', () => {
    const html = render([]);
    expect(html).toContain('data-panel="closed"');
    expect(classOf(html, 'data-canvas-toolbar')).not.toContain('hidden');
    expect(classOf(html, 'data-testid="canvas-help"')).not.toContain('hidden');
    expect(html).toContain('data-testid="show-flow-summary"');
  });
});
