// The card of backlog 312 on the campaign page: what it says, what it leaves out for a channel without figures, and when it is not there.
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ report: {} as Record<string, unknown>, asked: [] as string[] }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatDate: (at: string) => `on ${at.slice(0, 10)}` }) }));
vi.mock('@/components/analytics/shared', async (original) => ({
  ...(await original<typeof import('@/components/analytics/shared')>()),
  useReport: (path: string, query: string) => {
    h.asked.push(`${path}?${query}`);
    return { data: null, error: false, status: null, refusal: null, loading: false, refreshing: false, retry: () => {}, ...h.report };
  },
}));

import en from '../../../messages/en.json';
import type { CampaignDetails } from '@/lib/analytics/campaign-reports';
import { CampaignReportCard } from './campaign-report-card';

const details = (over: Partial<CampaignDetails> = {}): CampaignDetails => ({
  pauses: { since: null, lines: [], more: false }, reactions: { people: 1200, sent: 5000, known: 5000, top: [{ emoji: '👍', people: 1000 }] }, optOuts: 1, ...over,
});
const render = (over?: Partial<CampaignDetails>, status = 'sent', sms = false) => {
  if (over) h.report = { data: { details: details(over) } };
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={en}><CampaignReportCard campaignId="c1" sms={sms} status={status} /></NextIntlClientProvider>);
};
const text = (html: string) => html.split(/<[^>]+>/).filter(Boolean).join(' ');
beforeEach(() => Object.assign(h, { report: {}, asked: [] }));

describe('campaign report card', () => {
  it('shows reactions, opt-outs after the campaign, and says so when it was never paused', () => {
    const html = text(render({}));
    expect(h.asked).toEqual(['campaign-details?campaignId=c1&status=sent']);
    for (const part of ['1,200 people reacted', '1,000', '1 person opted out after this campaign', 'the latest one counts', 'Never paused or cancelled']) expect(html).toContain(part);
    expect(html).not.toContain('Reactions are known for');
    expect(text(render({ reactions: { people: 0, sent: 9, known: 7, top: [] } }))).toContain('Reactions are known for 7 of 9 messages.');
  });

  it('lists pauses with the person or the reason, a new reason as "other", and since when it is known', () => {
    const line = { state: 'paused', reason: null, person: null, former: false, at: '2026-12-20T10:00:00.000Z' };
    const html = text(render({ pauses: { since: '2026-12-01T00:00:00.000Z', more: true, lines: [
      { ...line, state: 'cancelled', person: 'Ravi' }, { ...line, state: 'sending' }, { ...line, reason: 'spam_limit' }, { ...line, reason: 'held_dropped' }, { ...line, reason: 'made_up_later' }] } }));
    for (const part of ['Cancelled', 'Ravi', 'Sending', "Meta&#x27;s spam limit", 'Meta dropped held messages', 'Other reason', 'Only the latest 5 are shown.', 'Recorded since on 2026-12-01.']) expect(html).toContain(part);
    expect(html).not.toContain('made_up_later');
    // An empty past is not "never".
    const old = text(render({ pauses: { since: '2026-12-01T00:00:00.000Z', more: false, lines: [] } }));
    expect(old).toContain('Recorded since');
    expect(old).not.toContain('Never paused');
    // Nor is a paused or cancelled campaign whose line is gone or was not written.
    for (const [status, word] of [['paused', 'Paused'], ['cancelled', 'Cancelled']]) for (const since of [null, '2026-12-01T00:00:00.000Z']) {
      const now = text(render({ pauses: { since, more: false, lines: [] } }, status));
      expect(now).toContain(` ${word}`);
      expect(now).not.toContain('Never');
    }
    // Just cancelled: its line is on the way.
    h.report = { refreshing: true, data: { details: details() } };
    expect(text(render(undefined, 'cancelled'))).not.toMatch(/Cancelled|Never/);
    expect(text(render({ pauses: { since: null, more: false, lines: [{ ...line, former: true }] } }))).toContain('Former member');
  });

  it('does not blame Meta for the pauses of an SMS campaign, nor leave a pause by the worker unexplained', () => {
    const line = { state: 'paused', reason: null as string | null, person: null as string | null, former: false, at: '2026-12-20T10:00:00.000Z' };
    const lines = [{ ...line, reason: 'payment_issue' }, { ...line, reason: 'template_unavailable' }, { ...line, reason: 'token_invalid' }, { ...line, reason: 'template_changed' }, line, { ...line, state: 'sending' }, { ...line, person: 'Ravi' }];
    const html = text(render({ reactions: null, optOuts: null, pauses: { since: null, more: false, lines } }, 'paused', true));
    expect(html).not.toMatch(/Meta|reconnected/);
    expect(html.match(/Other reason/g)).toHaveLength(4);
    for (const part of ['Template changed', 'Ravi']) expect(html).toContain(part);
    // On WhatsApp a line without either stays as it was.
    expect(text(render({ pauses: { since: null, more: false, lines: [line] } }, 'paused'))).not.toContain('Other reason');
  });

  it('says nothing about reactions and opt-outs on other channels or before a message went out', () => {
    for (const over of [{ reactions: null, optOuts: null }, { reactions: { people: 0, sent: 0, known: 0, top: [] }, optOuts: 0 }]) {
      const html = text(render(over));
      expect(html).not.toMatch(/reacted|opted out/i);
      expect(html).toContain('Pauses and cancellation');
    }
  });

  it('is not there for a member without these figures, and can be asked again when the server is busy', () => {
    for (const status of [403, 404]) { h.report = { error: true, status }; expect(render()).toBe(''); }
    h.report = { error: true, status: 503, refusal: { code: 'busy' } };
    expect(text(render())).toContain(en.Analytics.inboxReports.busy);
  });
});
