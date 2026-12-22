// The message log page (v1.3-n), rendered to markup with the real English texts.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import en from '../../../../messages/en.json';
import hi from '../../../../messages/hi.json';
import type { MessageLogItem } from '@/lib/reports/message-log';
import type { MessageLogExportRun } from '@/lib/reports/message-log-request';
import { MESSAGE_LOG_SOURCES, MESSAGE_LOG_STATUSES } from '@/lib/reports/message-log-config';
import { appendPage, ExportsCard, ExportTextOption, exportBody, isPhoneSearch, logQuery, MessageLogView } from './message-log-tab';

const render = (node: React.ReactNode, locale: 'en' | 'hi' = 'en') => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={locale === 'en' ? en : hi} timeZone="UTC" onError={(error) => { throw error; }}>{node}</NextIntlClientProvider>);

const item = (over: Partial<MessageLogItem> = {}): MessageLogItem => ({
  id: 'm1', at: '2027-02-01T10:00:00.000Z', conversation_id: 'c1', channel: 'whatsapp', contact: { id: 'p1', name: 'Asha', phone: '+919812345678' },
  number: { id: 'n1', label: 'Shop' }, source: 'team', sender_name: 'Ravi', type: 'text', template_name: null, campaign: null, status: 'delivered',
  failure: null, pricing: null, ...over,
});
const view = (over: Partial<React.ComponentProps<typeof MessageLogView>> = {}) => (
  <MessageLogView messages={[item()]} timeZone="UTC" hasMore={false} more="idle" onMore={() => {}} loading={false} error={false} tooLong={false}
    onRetry={() => {}} masked={false} filters={{ source: '', status: '', phone: '' }} onFilters={() => {}} {...over} />);

describe('MessageLogView', () => {
  it('shows a row per message with its sender, reason and price, linked to its chat', () => {
    const html = render(view({ messages: [
      item(),
      item({ id: 'm2', source: 'campaign', campaign: { id: 'b1', name: 'Diwali' }, sender_name: null, type: 'template', template_name: 'offer', status: 'failed',
        failure: { code: 131047, reason: 'window_closed', retry: 'after_customer_replies' }, pricing: { category: 'marketing_lite', billable: false } }),
    ] }));
    expect(html.match(/<tr/g)).toHaveLength(3);
    expect(html).toContain('href="/inbox?c=c1"');
    for (const text of ['Team member', 'Ravi', 'Campaign', 'Diwali', 'offer', 'Failed', en.FailureReasons.reasons.window_closed.title.replaceAll("'", '&#x27;'), 'Marketing · free'])
      expect(html).toContain(text);
    expect(html).not.toContain('131047');
  });

  it('splits the rows shown by status, with everything unfinished as Other', () => {
    const html = render(view({ messages: [item(), item({ id: 'm2', status: 'sending' })] }));
    expect(html).toContain('<section aria-label="Of the 2 messages shown"');
    expect(html).toContain('>Other</span>');
    expect(html).not.toContain('>Failed</span>');
    expect(html).toContain('>50%<');
    expect(render(view({ messages: [] }))).not.toContain('messages shown');
  });

  it('keeps the old rows on screen but offers no further page while new filters load', () => {
    const html = render(view({ hasMore: true, refreshing: true }));
    expect(html).toContain('data-refreshing="true"');
    expect(html).toContain('href="/inbox?c=c1"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Load more/);
  });

  it('has a label for every source, status, channel and unlisted type, in English and Hindi', () => {
    const rows = [...MESSAGE_LOG_SOURCES.map((source) => item({ id: source, source })), ...MESSAGE_LOG_STATUSES.map((status) => item({ id: status, status })),
      item({ id: 'w', channel: 'webchat' }), item({ id: 'i', channel: 'instagram', type: 'story_reply' })];
    for (const locale of ['en', 'hi'] as const) expect(render(view({ messages: rows }), locale).match(/<tr/g)).toHaveLength(rows.length + 1);
  });

  it('labels each value for the phone layout and leaves out the empty ones there', () => {
    const html = render(view());
    for (const col of ['time', 'channel', 'number', 'source', 'type'] as const)
      expect(html).toContain(`data-label="${en.Analytics.messageLog.cols[col]}"`);
    expect(html.match(/<td[^>]*max-sm:hidden/g)).toHaveLength(2); // no failure reason, no price
    expect(html).toContain('role="columnheader"');
  });

  it('hides the number search from members who see masked numbers', () => {
    expect(render(view())).toContain('type="tel"');
    expect(render(view({ masked: true }))).not.toContain('type="tel"');
  });

  it('offers more rows only when there are some, and the export only when given', () => {
    expect(render(view())).not.toContain('Load more');
    expect(render(view({ hasMore: true }))).toContain('Load more');
    expect(render(view({ hasMore: true, more: 'failed' }))).toContain('could not be loaded');
    expect(render(view())).not.toContain('Export CSV');
    expect(render(view({ exports: <ExportsCard runs={[]} onNew={() => {}} /> }))).toContain('Export CSV');
  });

  it('explains an empty list and a range that is too long', () => {
    expect(render(view({ messages: [] }))).toContain('No messages found');
    const partly = render(view({ messages: [], hasMore: true }));
    for (const text of ['No matching messages so far', 'Load more']) expect(partly).toContain(text);
    expect(partly).not.toContain('No messages found');
    const html = render(view({ messages: null, error: true, tooLong: true }));
    expect(html).toContain('up to 90 days');
    expect(html).not.toContain('<table');
  });
});

describe('the export', () => {
  const run = (over: Partial<MessageLogExportRun>): MessageLogExportRun => ({ id: 'r1', status: 'ready', created_at: '2027-02-01T10:00:00.000Z',
    row_count: 1200, truncated: false, expires_at: '2027-02-08T10:00:00.000Z', include_text: false, ...over });

  it('links a ready file to the audited download and says what it holds', () => {
    const html = render(<ExportsCard runs={[run({ truncated: true, include_text: true })]} onNew={() => {}} />);
    for (const text of ['/api/analytics/reports/r1/download', '1,200 rows', 'not every message fitted', 'with message text', 'Available until']) expect(html).toContain(text);
  });

  it('offers no download while a file is being prepared, failed or expired', () => {
    for (const [status, text] of [['queued', 'Preparing'], ['running', 'Preparing'], ['failed', 'Failed'], ['expired', 'Expired']] as const) {
      const html = render(<ExportsCard runs={[run({ status, row_count: null })]} onNew={() => {}} />);
      expect(html).toContain(text);
      expect(html).not.toContain('/download');
    }
  });

  it('shows the text choice unticked and sends it as include_text with the filters shown', () => {
    expect(render(<ExportTextOption checked={false} onChange={() => {}} />)).toContain('aria-checked="false"');
    const query = logQuery('preset=30d&channel=whatsapp', { source: 'ai', status: '', phone: '+91 98' });
    expect(exportBody(query, false)).toEqual({ preset: '30d', channel: 'whatsapp', source: 'ai', phone: '+91 98', include_text: false });
    expect(exportBody(query, true).include_text).toBe(true);
  });
});

it('appends a page without repeating a row, and checks a number before searching', () => {
  expect(appendPage([item(), item({ id: 'm2' })], [item({ id: 'm2' }), item({ id: 'm3' })]).map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
  expect(['+91 98123-45678', '98123'].map(isPhoneSearch)).toEqual([true, true]);
  expect(['asha', '+', '1'.repeat(40)].map(isPhoneSearch)).toEqual([false, false, false]);
});
