import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';

vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/lib/data/client', () => ({ createClient: () => { throw new Error('no data reads during a static render'); } }));

const { LeadStageSection, stageTrack } = await import('./lead-stage-section');

const stages = [
  { id: 's1', name: 'New', pipeline_id: 'p1' },
  { id: 'x1', name: 'Elsewhere', pipeline_id: 'p2' },
  { id: 's2', name: 'Qualified', pipeline_id: 'p1' },
  { id: 's3', name: 'Won', pipeline_id: 'p1' },
];

describe('stageTrack', () => {
  it("offers only the deal's own pipeline, in order, with the current stage", () => {
    const track = stageTrack({ pipeline_id: 'p1', stage_id: 's2' }, stages);
    expect(track.path.map((s) => s.id)).toEqual(['s1', 's2', 's3']);
    expect(track.at).toBe(1);
    expect(track.current?.name).toBe('Qualified');
  });

  it('falls back to the first stage when the current one is not listed', () => {
    const track = stageTrack({ pipeline_id: 'p1', stage_id: 'gone' }, stages);
    expect(track.at).toBe(0);
    expect(track.current?.id).toBe('s1');
  });

  it('has nothing to offer for a pipeline without stages', () => {
    const track = stageTrack({ pipeline_id: 'p9', stage_id: 's1' }, stages);
    expect(track.path).toEqual([]);
    expect(track.current).toBeUndefined();
  });
});

describe('LeadStageSection', () => {
  const render = (embedded: boolean) =>
    renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={en}>
        <LeadStageSection contactId="c1" embedded={embedded} />
      </NextIntlClientProvider>
    );

  it('shows the empty line before any open lead is read', () => {
    const html = render(false);
    expect(html).toContain(en.Inbox.sidebar.leadStage);
    expect(html).toContain(en.Inbox.sidebar.leadStageEmpty);
  });

  it('renders nothing embedded without an open lead', () => {
    expect(render(true)).toBe('');
  });
});
