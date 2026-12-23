// The export window (v3.0-f): what it shows for each choice, and the calls behind its button and list.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<typeof import('@/lib/auth/client')>()), authFetch: h.fetch }));

import type { ChatExport } from '@/lib/inbox/chat-export';
import { CHAT_EXPORT_ERRORS, CHAT_EXPORT_POLL_MS, exportChat, loadChatExports, pollWhilePending, type ChatExportChoices } from './chat-export-api';
import { ChatExportForm, ChatExportList } from './chat-export-dialog';

const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>);
const CHOICES: ChatExportChoices = { format: 'csv', from: '', to: '', media: false, email: false };
const OPTIONS = { emailAvailable: true, mediaLimitMb: 250, linkHours: 24 };
const form = (choices: Partial<ChatExportChoices> = {}, options = OPTIONS) =>
  render(<ChatExportForm choices={{ ...CHOICES, ...choices }} onChange={() => {}} options={options} busy={false} onSubmit={() => {}} />);
const ITEM: ChatExport = {
  id: 'e1', conversationId: 'c1', format: 'xlsx', from: '2026-11-01', to: null, media: true, email: false, status: 'ready', messageCount: 3, mediaCount: 1,
  mediaSkipped: 2, truncated: true, byteSize: 2048, error: null, createdAt: '2026-11-13T09:00:00.000Z', finishedAt: null, expiresAt: '2026-11-14T09:00:00.000Z',
};
const list = (over: Partial<ChatExport> = {}) => render(<ChatExportList exports={[{ ...ITEM, ...over }]} downloading={null} onDownload={() => {}} />);
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

beforeEach(() => { h.fetch.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

it('says null (the old CSV download) on 404, and the options otherwise', async () => {
  h.fetch.mockResolvedValueOnce(reply(404, { error: 'not_found' }));
  expect(await loadChatExports('c1')).toBeNull();
  h.fetch.mockResolvedValueOnce(reply(200, { exports: [] }));
  expect(await loadChatExports('c1')).toEqual({ exports: [] });
  h.fetch.mockResolvedValueOnce(reply(500, {}));
  await expect(loadChatExports('c1')).rejects.toMatchObject({ key: 'failed' });
});

it('downloads by default, and prepares a file with attachments or an email', () => {
  expect(form()).toContain('Download</button>');
  for (const choice of [{ media: true }, { email: true }]) expect(form(choice)).toContain('Prepare export</button>');
});

it('offers the email only when this server can send one', () => {
  expect(form()).toContain('Email me a link when it is ready');
  expect(form({}, { ...OPTIONS, emailAvailable: false })).not.toContain('Email me');
});

it('saves a direct download, and queues one that is too long', async () => {
  h.fetch.mockResolvedValueOnce(reply(200, {}));
  expect(await exportChat('c1', { ...CHOICES, from: '2026-11-01' }, async () => 'ravi.csv')).toEqual({ kind: 'saved', name: 'ravi.csv' });
  expect(h.fetch.mock.calls).toEqual([['/api/conversations/c1/export?format=csv&from=2026-11-01', { cache: 'no-store' }]]);
  h.fetch.mockReset();
  h.fetch.mockResolvedValueOnce(reply(409, { error: 'too_large' })).mockResolvedValueOnce(reply(202, { export: ITEM }));
  expect(await exportChat('c1', CHOICES)).toMatchObject({ kind: 'queued', long: true });
  expect(h.fetch.mock.calls[1][0]).toBe('/api/conversations/c1/exports');
  expect(JSON.parse(h.fetch.mock.calls[1][1].body)).toEqual({ format: 'csv', media: false, email: false });
});

it('asks for a prepared file at once with attachments, and passes a refusal on', async () => {
  h.fetch.mockResolvedValueOnce(reply(202, { export: ITEM }));
  expect(await exportChat('c1', { ...CHOICES, media: true, to: '2026-11-02' })).toMatchObject({ kind: 'queued', long: false });
  expect(h.fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(h.fetch.mock.calls[0][1].body)).toEqual({ format: 'csv', media: true, email: false, to: '2026-11-02' });
  h.fetch.mockResolvedValueOnce(reply(429, { error: 'too_many_pending' }));
  await expect(exportChat('c1', { ...CHOICES, email: true })).rejects.toMatchObject({ key: 'too_many_pending' });
  h.fetch.mockResolvedValueOnce(reply(429, { error: 'Too many requests' }));
  await expect(exportChat('c1', CHOICES)).rejects.toMatchObject({ key: 'rate_limited' });
  expect(Object.keys(messages.Inbox.chatExport.errors).sort()).toEqual([...CHAT_EXPORT_ERRORS].sort());
});

it('lists a ready export with its size, limits and expiry, and no download while it is prepared', () => {
  const html = list();
  for (const text of ['Excel · with files', 'Ready', 'From Nov 1, 2026', '2 kB', '2 files left out', 'Only the newest messages', 'Link expires', 'Download'])
    expect(html).toContain(text);
  for (const status of ['queued', 'running', 'failed', 'expired'] as const) expect(list({ status })).not.toContain('Download');
  expect(list({ status: 'queued' })).toContain('Preparing');
  expect(render(<ChatExportList exports={[]} downloading={null} onDownload={() => {}} />)).toBe('');
});

it('asks again only while something is being prepared', () => {
  vi.useFakeTimers();
  const reload = vi.fn();
  expect(pollWhilePending([{ status: 'ready' }, { status: 'failed' }], reload)).toBeUndefined();
  const stop = pollWhilePending([{ status: 'ready' }, { status: 'running' }], reload);
  vi.advanceTimersByTime(CHAT_EXPORT_POLL_MS * 2);
  expect(reload).toHaveBeenCalledTimes(2);
  stop?.();
  vi.advanceTimersByTime(CHAT_EXPORT_POLL_MS * 2);
  expect(reload).toHaveBeenCalledTimes(2);
});
