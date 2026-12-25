// "Send existing contacts" (left-b): what the admin sees before, during and after a run, and the question before anything is sent.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn(), confirm: vi.fn(), buttons: [] as { children: unknown; onClick?: () => void }[] }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<typeof import('@/lib/auth/client')>()), authFetch: h.fetch }));
vi.mock('@/components/ui/confirm-dialog', async (original) => ({ ...(await original<typeof import('@/components/ui/confirm-dialog')>()), useConfirm: () => h.confirm }));
vi.mock('@/components/ui/button', async (original) => ({
  ...(await original<typeof import('@/components/ui/button')>()),
  Button: (props: { children: React.ReactNode; onClick?: () => void }) => { h.buttons.push(props); return <button type="button">{props.children}</button>; },
}));

import { CRM_BACKFILL_STOP_CODES, CRM_CORE_SOURCES, type CrmBackfillPreview, type CrmBackfillRunDto } from '@/lib/integrations/crm/providers';
import { CrmBackfillView } from './crm-backfill';

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'));
const changed = vi.fn(async () => {});
const run = (over: Partial<CrmBackfillRunDto> = {}): CrmBackfillRunDto =>
  ({ id: 'r', status: 'running', queued: 100, cap: 2000, stop_code: null, created_at: '2026-12-22T05:00:00.000Z', finished_at: null, ...over });
const view = (over: Partial<CrmBackfillPreview> = {}) => {
  h.buttons = [];
  const data = { eligible: 2500, will_send: 2000, cap: 2000, fields: { core: CRM_CORE_SOURCES, custom: [{ name: 'Shoe size', target: 'size' }] }, run: null, ...over };
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages('en')} timeZone="Asia/Kolkata">
    <CrmBackfillView provider="hubspot" data={data} onChanged={changed} /></NextIntlClientProvider>);
};
const press = (label: string) => h.buttons.find((b) => JSON.stringify(b.children).includes(label))!.onClick!();

beforeEach(() => { h.fetch.mockReset(); h.confirm.mockReset(); changed.mockClear(); });

describe('Send existing contacts', () => {
  it('shows how many, the limit and every field', () => {
    const html = view();
    for (const text of ['2,500 contacts to send', 'Up to 2,000 per run', 'Name, phone, email, company and city', 'Shoe size to size', 'linked, not added twice', 'Send 2,000 contacts'])
      expect(html).toContain(text);
  });
  it('asks with the fields before it starts, and sends nothing after a no', async () => {
    view();
    h.confirm.mockResolvedValueOnce(false);
    press('Send 2,000');
    await vi.waitFor(() => expect(h.confirm).toHaveBeenCalledTimes(1));
    expect(h.confirm.mock.calls[0][0]).toEqual({ title: 'Send contacts to HubSpot?',
      body: '2,000 contacts leave Bodhinox for HubSpot, with: Name, phone, email, company and city, Shoe size.' });
    await Promise.resolve();
    expect(h.fetch).not.toHaveBeenCalled();
    h.confirm.mockResolvedValueOnce(true);
    h.fetch.mockResolvedValueOnce(Response.json({ run: run() }, { status: 202 }));
    press('Send 2,000');
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(h.fetch).toHaveBeenCalledWith('/api/integrations/crm/hubspot/backfill', { method: 'POST' });
  });
  it('shows the progress and Stop while it runs, and no second start', async () => {
    const html = view({ run: run() });
    expect(html).toContain('Queued 100 of up to 2,000');
    expect(html).toContain('up to 100 contacts that are already queued still go out');
    expect(html).not.toContain('Send 2,000');
    h.fetch.mockResolvedValueOnce(Response.json({ stopped: true }));
    press('Stop');
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(h.fetch).toHaveBeenCalledWith('/api/integrations/crm/hubspot/backfill', { method: 'DELETE' });
    expect(h.confirm).not.toHaveBeenCalled();
  });
  it('says how the last run ended, and when nobody is left', () => {
    expect(view({ run: run({ status: 'stopped', stop_code: 'reconnect_needed' }) })).toContain('because HubSpot needs a new sign-in');
    expect(view({ run: run({ status: 'done', stop_code: 'cap_reached' }) })).toContain('Start again to send the rest');
    const done = view({ eligible: 0, will_send: 0, run: run({ status: 'done', stop_code: 'cap_reached' }) });
    for (const text of ['No contacts to send', 'already linked or was tried before', '100 contacts were queued']) expect(done).toContain(text);
    expect(h.buttons).toEqual([]);
  });
  it('a run that lost its job can be started again', () => {
    const html = view({ run: run({ status: 'stopped', stop_code: 'stalled' }) });
    for (const text of ['stopped unexpectedly', 'Send 2,000 contacts']) expect(html).toContain(text);
    expect(html).not.toContain('Queued 100');
  });
  it.each(['en', 'es', 'ko', 'pt', 'hi'])('has a text for every reason a run stops (%s)', (locale) => {
    expect(Object.keys(messages(locale).Crm.backfill.stopCodes).sort()).toEqual([...CRM_BACKFILL_STOP_CODES].sort());
  });
});
