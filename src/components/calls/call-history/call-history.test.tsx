// The call history page body, the chat line and the contact timeline's merge (v2.0-d), rendered to static markup.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import en from '../../../../messages/en.json';
import es from '../../../../messages/es.json';
import ko from '../../../../messages/ko.json';
import pt from '../../../../messages/pt.json';
import { mergeTimeline } from '@/components/contacts/contact-timeline';
import type { CallListItem } from '@/lib/calls/call-list';
import type { TimelineItem } from '@/lib/events/timeline';
import { NO_FILTERS } from './call-api';
import { CallHistoryView } from './call-history';
import { CallLine } from './call-line';

const call = (over: Partial<CallListItem> = {}): CallListItem => ({
  id: 'call-1', direction: 'inbound', status: 'missed', started_at: '2027-01-01T10:00:00.000Z', accepted_at: null, ended_at: '2027-01-01T10:00:20.000Z',
  duration_seconds: null, ring_seconds: 20, returned: false, conversation_id: 'conv-1', contact: { id: 'c', name: 'Asha', phone: '+91 ••••• 1234' },
  number: { id: 'n', label: 'Sales line' }, answered_by: null, ...over,
});
const answered = call({ id: 'call-2', status: 'completed', returned: null, accepted_at: '2027-01-01T10:00:05.000Z', duration_seconds: 125, answered_by: { id: 'u', name: 'Olu' } });
const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
const view = (props: Partial<React.ComponentProps<typeof CallHistoryView>> = {}) => render(
  <CallHistoryView filters={NO_FILTERS} onFilters={() => {}} numbers={[]} members={[]} calls={[call()]} failed={false} onRetry={() => {}}
    hasMore={false} loadingMore={false} onMore={() => {}} exporting={false} chatHref={(id) => `/whatsapp/inbox?c=${id}`} {...props} />);
const h = en.Calls.history;

describe('call history', () => {
  it('lists a call with its number, status and chat link; "Not returned" only when nobody called back', () => {
    const html = view();
    for (const text of ['Asha', 'Sales line', h.statuses.missed, h.notReturned, 'href="/whatsapp/inbox?c=conv-1"']) expect(html).toContain(text);
    expect(view({ calls: [call({ returned: true })] })).not.toContain(h.notReturned);
    const done = view({ calls: [answered] });
    expect(done).not.toContain(h.notReturned);
    expect(done).toContain('2 min 5 s');
    expect(done).toContain('Olu');
    expect(view({ calls: [call({ contact: null, conversation_id: null })] })).toContain(en.Calls.unknownCaller);
    expect(view({ calls: [call({ contact: null, conversation_id: null })] })).not.toContain('/whatsapp/inbox');
  });

  it('keeps names and phone numbers in their own direction (Arabic)', () => {
    expect(view()).toMatch(/<bdi[^>]*>Asha<\/bdi>/);
    expect(view()).toMatch(/<bdi[^>]*>Sales line<\/bdi>/);
    expect(view({ calls: [call({ contact: { id: 'c', name: null, phone: '+91 ••••• 1234' } })] })).toMatch(/dir="ltr"[^>]*>\+91 ••••• 1234</);
  });

  it('marks a call that came in outside calling hours (left-a)', () => {
    expect(view()).not.toContain('data-call-outside-hours');
    const html = view({ calls: [call({ outside_hours: true })] });
    expect(html).toContain('data-call-outside-hours');
    expect(html).toContain(h.outsideHours);
    expect(html).toContain(h.statuses.missed);
  });

  it('shows Export only when it is offered (admins) and Load more only when there is a next page', () => {
    expect(view()).not.toContain('data-calls-export');
    expect(view({ onExport: () => {} })).toContain('data-calls-export');
    expect(view()).not.toContain('data-calls-more');
    expect(view({ hasMore: true })).toContain('data-calls-more');
  });

  it('offers the teammate filter on every tab but Missed', () => {
    const members = [{ id: 'u', label: 'Olu' }, { id: 'v', label: 'Mina' }];
    expect(view({ members })).toContain(`aria-label="${h.answeredBy}"`);
    expect(view({ members, filters: { ...NO_FILTERS, tab: 'missed' } })).not.toContain(`aria-label="${h.answeredBy}"`);
  });

  it('has loading, empty, error and wrong-date states', () => {
    expect(view({ calls: null })).toContain('data-calls-loading');
    expect(view({ calls: [] })).toContain(h.empty);
    expect(view({ calls: [], filters: { ...NO_FILTERS, tab: 'missed' } })).toContain(h.emptyMissed);
    const failed = view({ calls: [], failed: true });
    expect(failed).toContain(h.failed);
    expect(failed).toContain(en.UiPrimitives.retry);
    expect(failed).not.toContain(h.empty);
    expect(view({ filters: { ...NO_FILTERS, from: '2027-01-02', to: '2027-01-01' } })).toContain(h.badDates);
  });

  it('draws the chat line', () => {
    const html = render(<CallLine call={answered} />);
    expect(html).toContain('data-call-line="completed"');
    expect(html).toContain('Incoming call · 2 min 5 s · answered by Olu · 10:00');
    expect(render(<CallLine call={call()} />)).toContain('Missed call · 10:00');
  });

  it('has the same keys in every language', () => {
    const keys = (value: unknown, at = ''): string[] =>
      typeof value === 'object' && value ? Object.entries(value).flatMap(([k, v]) => keys(v, `${at}.${k}`)) : [at];
    for (const other of [es, ko, pt]) expect(keys(other.Calls)).toEqual(keys(en.Calls));
  });
});

describe('contact timeline with calls', () => {
  const event = (id: string, at: string) => ({ id, occurred_at: at }) as TimelineItem;
  it('puts calls among events by time and leaves the feed order alone without calls', () => {
    const events = [event('e2', '2027-01-01T12:00:00Z'), event('e1', '2027-01-01T09:00:00Z')];
    expect(mergeTimeline(events, [call()]).map((e) => e.event?.id ?? e.call?.id)).toEqual(['e2', 'call-1', 'e1']);
    expect(mergeTimeline(events, []).map((e) => e.event?.id)).toEqual(['e2', 'e1']);
  });
});
