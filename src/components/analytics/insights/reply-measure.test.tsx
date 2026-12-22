// v3.0-e on the analytics pages: the clock time / business hours choice and "Download picture" on chart cards.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ reports: {} as Record<string, unknown>, canvas: vi.fn(), saved: [] as string[] }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: null }) }));
vi.mock('@/components/analytics/shared', async (original) => ({
  ...(await original<typeof import('@/components/analytics/shared')>()),
  useReport: (path: string) => ({ data: h.reports[path] ?? null, error: false, loading: false, retry: () => {} }),
}));
vi.mock('modern-screenshot', () => ({ domToCanvas: h.canvas }));
vi.mock('./csv', async (original) => ({
  ...(await original<typeof import('./csv')>()), saveBlob: (_blob: Blob, file: string) => { h.saved.push(file); },
}));

import { downloadCardPicture, inPicture } from './chart-picture';
import { AnalyticsFiltersProvider } from './context';
import { ConversationsTab } from './conversations-tab';
import { InsightCard } from './parts';
import { ReplyMeasureControl } from './reply-measure';
import { TeamTab } from './team-tab';

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      <AnalyticsFiltersProvider>{node}</AnalyticsFiltersProvider>
    </NextIntlClientProvider>,
  );
const M = 'Analytics.insights.replyMeasure';
const options = (replyTime: unknown, xlsx = false) => { h.reports.options = { xlsx, replyTime }; };
const member = { userId: 'u1', name: 'Xia', role: 'agent', presence: 'online', newC: 1, closed: 0, resolved: 0, frtMedian: 3600, frtP90: 3600, frtCount: 1,
  frtOpenMedian: 1200, frtOpenP90: 1200, frtOpenCount: 1, resMedian: null, msgs: 1, failed: 0, handled: 1 };

beforeEach(() => { h.reports = { team: { members: [member], previous: [] } }; h.saved = []; h.canvas.mockReset(); });
afterEach(() => vi.unstubAllGlobals());

describe('the first reply measure', () => {
  it('shows nothing while the measure is off, or before the options are known', () => {
    expect(render(<ReplyMeasureControl />)).toBe('');
    options(null);
    expect(render(<ReplyMeasureControl />)).toBe('');
    for (const tab of [<TeamTab key="t" />, <ConversationsTab key="c" />]) expect(render(tab)).not.toContain(M);
  });

  it('offers Start measuring to admins and owners only', () => {
    options({ since: null, defaultMeasure: 'clock', canEdit: true });
    const html = render(<ReplyMeasureControl />);
    expect(html).toContain(`${M}.start<`);
    expect(html).not.toContain(`${M}.open`);
    // Nothing is measured yet, so no column.
    expect(render(<TeamTab />)).not.toContain(`${M}.column`);
    options({ since: null, defaultMeasure: 'clock', canEdit: false });
    expect(render(<ReplyMeasureControl />)).toBe('');
  });

  it('lets everyone switch once measured, starting from the workspace default, and adds the column', () => {
    options({ since: '2026-12-01', defaultMeasure: 'open', canEdit: false });
    const html = render(<ReplyMeasureControl />);
    for (const key of ['clock', 'open', 'since', 'dash']) expect(html).toContain(`${M}.${key}`);
    expect(html).not.toContain(`${M}.useDefault`);
    const team = render(<TeamTab />);
    expect(team).toContain(`${M}.column`);
    expect(team).toContain(`${M}.named`);
    options({ since: '2026-12-01', defaultMeasure: 'clock', canEdit: true });
    const clock = render(<TeamTab />);
    expect(clock).toContain(`${M}.column`);
    expect(clock).not.toContain(`${M}.named`);
  });
});

describe('Download picture', () => {
  const card = <InsightCard picture title="Trend">chart</InsightCard>;

  it('is on chart cards only, and only while the server allows it', () => {
    expect(render(card)).not.toContain('Analytics.insights.picture.download');
    options(null, true);
    const html = render(card);
    expect(html).toContain('aria-label="Analytics.insights.picture.download"');
    expect(html).toContain('data-no-picture');
    expect(render(<InsightCard title="Table">rows</InsightCard>)).not.toContain('picture');
  });

  it('draws the card without its button and saves a PNG named after it', async () => {
    vi.stubGlobal('document', { body: 'body', documentElement: 'html' });
    vi.stubGlobal('getComputedStyle', (el: unknown) => ({ backgroundColor: el === 'body' ? 'rgb(1, 2, 3)' : 'rgba(0, 0, 0, 0)' }));
    h.canvas.mockResolvedValue({ toBlob: (done: (b: Blob | null) => void, type: string) => done(new Blob(['x'], { type })) });
    const section = {} as HTMLElement;
    expect(await downloadCardPicture(section, 'Median first reply')).toBe('median-first-reply.png');
    expect(h.saved).toEqual(['median-first-reply.png']);
    expect(h.canvas).toHaveBeenCalledWith(section, expect.objectContaining({ scale: 2, backgroundColor: 'rgb(1, 2, 3)', filter: inPicture }));
    h.canvas.mockResolvedValue({ toBlob: (done: (b: Blob | null) => void) => done(null) });
    await expect(downloadCardPicture(section, 'x')).rejects.toThrow();
    expect(h.saved).toHaveLength(1);
  });

  it('leaves out marked parts and nothing else', () => {
    const element = (marked: boolean) => ({ nodeType: 1, hasAttribute: () => marked }) as unknown as Node;
    expect([inPicture(element(true)), inPicture(element(false)), inPicture({ nodeType: 3 } as Node)]).toEqual([false, true, true]);
  });
});
