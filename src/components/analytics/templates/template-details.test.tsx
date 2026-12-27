// The details of the template window (backlog 327): sources, reasons, a dash instead of a zero price, two currencies apart, no cost for
// who may not see it, the note for a limited member, and the busy answer.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ report: null as unknown, extra: {} as Record<string, unknown>, asked: [] as string[] }));
vi.mock('../shared', async (original) => ({
  ...(await original<typeof import('../shared')>()),
  useReport: (path: string, query: string) => {
    h.asked.push(`${path}?${query}`);
    return { data: h.report && { report: h.report }, error: false, status: null, refusal: null, loading: false, refreshing: false, retry: () => {}, ...h.extra };
  },
}));

import type { TemplateFigures, TemplateReport } from '@/lib/analytics/template-report';
import en from '../../../../messages/en.json';
import { TemplateDetails } from './template-details';

const figures = (extra: Partial<TemplateFigures> = {}): TemplateFigures => ({
  id: 'a', name: 'promo', sent: 10, delivered: 8, read: 4, replied: 1, clicked: 0, failed: 1, refused: 3,
  sources: [{ source: 'campaign', sent: 7 }, { source: 'sequence', sent: 2 }, { source: 'system', sent: 1 }],
  reasons: [{ reason: 'marketing_limit', refused: 3, failed: 1 }, { reason: 'marketing_opt_out', refused: 0, failed: 0 }], ...extra });
const cost = { amounts: [], charged: 2, free: 1, unpriced: 2, unreported: 5 };
const render = (report: Partial<TemplateReport>) => {
  h.report = { limited: false, templates: [figures()], choices: [], ...report };
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}><TemplateDetails templateId="a" startDay="2026-10-01" endDay="2026-10-07" /></NextIntlClientProvider>);
};
const text = (html: string) => html.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');
beforeEach(() => { h.extra = {}; h.asked = []; });

describe('TemplateDetails', () => {
  it('asks for the range of the window and shows sources and reasons, without a cost or a comparison', () => {
    const out = text(render({}));
    expect(h.asked).toEqual(['template-details?templateId=a&preset=custom&from=2026-10-01&to=2026-10-07']);
    expect(out).toContain('|Campaign|7|70%|Sequence|2|20%|Notices and other|1|10%|Sent|10|');
    expect(out).toContain('|Marketing limit for this person|3|1|Person stopped marketing messages|0|0|Total|3|1|');
    expect(out).not.toContain('Estimated cost');
    expect(out).not.toContain('Compare templates');
    expect(out).not.toContain('Only the numbers you have access to');
  });

  it('shows a dash without a price, and two currencies side by side', () => {
    const none = text(render({ templates: [figures({ cost })] }));
    expect(none).toContain('|Estimated cost |–|');
    expect(none).toContain('an estimate, not a bill');
    expect(none).toContain('|Charged, without a list price|2|');
    const two = text(render({ templates: [figures({ cost: { ...cost, amounts: [{ currency: 'INR', minor: 12050 }, { currency: 'USD', minor: 300 }] } })] }));
    expect(two).toMatch(/\|₹120\.50 · \$3\.00\|/);
  });

  it('names each template beside others, offers the choices, and says when numbers are left out', () => {
    const out = text(render({ limited: true, templates: [figures(), figures({ id: 'b', name: 'otp', sent: 0, delivered: 0 })], choices: [{ id: 'b', name: 'otp' }] }));
    expect(out).toContain('Only the numbers you have access to');
    expect(out).toContain('|Results: otp|');
    expect(out).toContain('|Delivered|0|–|');
    expect(out).toContain('Choose up to 4 other templates.');
  });

  it('says that the server is busy', () => {
    h.extra = { data: null, error: true, status: 503, refusal: { code: 'busy' } };
    expect(text(render({}))).toContain('The server is busy with other reports');
  });
});
