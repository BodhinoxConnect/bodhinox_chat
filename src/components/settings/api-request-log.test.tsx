// v1.3-o: the request log list under API keys.
import React from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'a', accountRole: 'admin', profileLoading: false }) }));

import en from '../../../messages/en.json';
import type { ApiRequestLogEntry } from '@/lib/api/request-log';
import { ApiRequestLog, ApiRequestLogList } from './api-request-log';

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en as never} timeZone="UTC">{node}</NextIntlClientProvider>);
const entry = (over: Partial<ApiRequestLogEntry>): ApiRequestLogEntry => ({
  id: '11111111-1111-4111-8111-111111111111', key_id: 'k', key_name: 'Zapier', method: 'GET', route: '/api/v1/contacts/:id',
  status: 200, duration_ms: 42, created_at: '2026-12-01T10:00:00.000Z', ...over });
const list = (entries: ApiRequestLogEntry[], hasMore = false) => render(
  <ApiRequestLogList entries={entries} hasMore={hasMore} loading={false} onMore={() => {}} />);

it('shows nothing until the server says the log is on', () => {
  expect(render(<ApiRequestLog keys={[{ id: 'k', name: 'Zapier' }]} />)).toBe('');
});

it('shows each call, marks errors and names a deleted key', () => {
  const ok = list([entry({})]);
  for (const text of ['GET /api/v1/contacts/:id', '200', 'Zapier', '42 ms', '11111111-1111-4111-8111-111111111111', 'Copy request id']) expect(ok).toContain(text);
  expect(ok).toContain('emerald');
  expect(ok).not.toContain('Load more');
  const bad = list([entry({ status: 403, key_name: null })], true);
  expect(bad).toContain('red-500');
  expect(bad).not.toContain('emerald');
  expect(bad).toContain('Deleted key');
  expect(bad).toContain('Load more');
});

it('says in words what was asked for and how it ended, only with access levels on (backlog 290)', () => {
  const rows = [entry({}), entry({ method: 'POST', route: '/api/v1/messages/prepare' }), entry({ method: 'POST', route: '/api/v1/broadcasts', status: 409 }),
    entry({ method: 'PATCH', status: 500 }), entry({ method: 'POST', route: '/api/v1/conversations/:id/messages', status: 502 }), entry({ method: 'POST', route: '/api/v1/messages', status: 500 }),
    entry({ method: 'POST', route: '/api/v1/messages', status: 409 }), entry({ method: 'POST', route: '/api/v1/messages', status: 403 }), entry({ method: 'POST', route: '/api/v1/messages', status: 503 })];
  const shown = render(<ApiRequestLogList entries={rows} hasMore={false} loading={false} showActions onMore={() => {}} />);
  for (const words of ['Read data · Done', 'Prepare a message · Done', 'Send a campaign · Refused', 'Change data · Failed', 'Send a message · Refused or unclear', 'Send a message · Refused<', 'Send a message · Failed']) expect(shown).toContain(words);
  // 502 and 500: the message may have gone out.
  expect(shown.match(/Send a message · Unclear/g)).toHaveLength(2);
  expect(list(rows)).not.toContain('Read data');
});

it('says when there are no calls', () => { expect(list([])).toContain('No API calls yet.'); });
