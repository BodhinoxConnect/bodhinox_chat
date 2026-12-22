// The IndiaMART card (ie-g): hidden until the route answers, the key field, the connected states, the auto-reply and the recent enquiries.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<typeof import('@/lib/auth/client')>()), authFetch: h.fetch }));
vi.mock('@/components/ui/confirm-dialog', async (original) => ({ ...(await original<typeof import('@/components/ui/confirm-dialog')>()), useConfirm: () => vi.fn() }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: 'Asia/Kolkata' }) }));
vi.mock('../numbers/use-whatsapp-numbers', () => ({ useWhatsAppNumbers: () => ({ numbers: [], loading: false }), numberLabel: () => '' }));

import type { IndiamartSettings } from '@/lib/integrations/indiamart/connection';
import { AutoReplyFields, IndiamartCard, IndiamartCardView, keyAfter, loadIndiamartSettings, sendIndiamartChange, toRuleDraft, type RuleDraft } from './indiamart-card';
import { deleteEnquiry, loadUnlinkedEnquiries, UnlinkedEnquiriesView } from './indiamart-unlinked';

const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>).replace(/&#x27;/g, "'");
const settings = (patch: Partial<IndiamartSettings> = {}): IndiamartSettings => ({
  connection: { status: 'active', keyLast4: 'Xg==', lastPullAt: '2026-12-20T10:00:00.000Z', lastLeadAt: null, lastErrorCode: null, connectedAt: '2026-12-19T10:00:00.000Z' },
  rule: null, templates: [], fields: [], recent: [], ...patch,
});
const view = (s: IndiamartSettings) => render(<IndiamartCardView settings={s} busy={false} onConnect={vi.fn()} onSave={vi.fn()} onDisconnect={vi.fn()} />);
const template = { name: 'hello', language: 'en', variable_count: 2 } as IndiamartSettings['templates'][number];

beforeEach(() => h.fetch.mockReset());

describe('IndiaMART card', () => {
  it('shows nothing until the route answered with 200', async () => {
    expect(render(<IndiamartCard />)).toBe('');
    for (const status of [404, 403]) {
      h.fetch.mockResolvedValueOnce(new Response('{}', { status }));
      expect(await loadIndiamartSettings()).toBeUndefined();
    }
    h.fetch.mockRejectedValueOnce(new TypeError('offline'));
    expect(await loadIndiamartSettings()).toBeUndefined();
  });
  it('asks for the key in an empty password field and says where to find it', () => {
    const html = view(settings({ connection: null }));
    expect(html).toContain('Lead Manager');
    expect(html).toContain('Do not use the same key in any other tool');
    const input = html.match(/<input[^>]*id="indiamart-api-key"[^>]*>/)![0];
    expect(input).toContain('type="password"');
    expect(input).toContain('value=""');
    expect(html).not.toContain('Auto-reply on WhatsApp');
  });
  it('sends the key in the body, and empties the field once it was stored', async () => {
    h.fetch.mockResolvedValueOnce(Response.json(settings()));
    const stored = await sendIndiamartChange('', 'POST', { apiKey: 'k' });
    expect(h.fetch).toHaveBeenCalledWith('/api/integrations/indiamart', expect.objectContaining({ method: 'POST', body: '{"apiKey":"k"}' }));
    expect(keyAfter(stored, 'k')).toBe('');
    h.fetch.mockResolvedValueOnce(Response.json({ code: 'invalid_key' }, { status: 400 }));
    const refused = await sendIndiamartChange('', 'POST', { apiKey: 'k' });
    expect(refused).toEqual({ ok: false, code: 'invalid_key' });
    expect(keyAfter(refused, 'k')).toBe('k');
  });
  it('shows an active connection without a key field, and a refused key with one', () => {
    const active = view(settings());
    expect(active).toContain('Key ending in Xg==');
    expect(active).toContain('Last new enquiry: never');
    expect(active).not.toContain('indiamart-api-key');
    const refused = view(settings({ connection: { ...settings().connection!, status: 'key_invalid', lastErrorCode: 'key_invalid' } }));
    expect(refused).toContain('Key refused');
    expect(refused).toContain('no longer accepts this key');
    expect(refused).toContain('indiamart-api-key');
    expect(view(settings({ connection: { ...settings().connection!, lastErrorCode: 'rate_limited' } }))).toContain('IndiaMART asked us to wait');
  });
  it('keeps the auto-reply switch off until buyers may be messaged, and Save until every value is chosen', () => {
    const fields = (draft: Partial<RuleDraft>, rule: IndiamartSettings['rule'] = null) => render(<AutoReplyFields draft={{ ...toRuleDraft(null), templateKey: 'hello|en', ...draft }}
      settings={{ templates: [template], rule }} busy={false} onChange={vi.fn()} onSave={vi.fn()} />);
    const enable = (html: string) => html.match(/<[^>]*data-testid="indiamart-enable"[^>]*>/)![0];
    const save = (html: string) => html.match(/<button[^>]*>(?:(?!<button).)*Save<\/button>/)![0].match(/^<button[^>]*>/)![0];
    expect(enable(fields({}))).toMatch(/disabled/);
    expect(enable(fields({ consentConfirmed: true }))).not.toMatch(/ disabled=|data-disabled/);
    expect(fields({})).toContain('People who send an enquiry on IndiaMART are told');
    expect(save(fields({ variableMap: { 1: 'first_name' } }))).toMatch(/ disabled=/);
    expect(save(fields({ variableMap: { 1: 'first_name', 2: 'product' } }))).not.toMatch(/ disabled=/);
    // Switching off can be saved although the template now has more variables than were filled in.
    const on = { enabled: true, templateName: 'hello', templateLanguage: 'en', whatsappConfigId: null, variableMap: { 1: 'first_name' }, consentConfirmedAt: '2026-12-20T10:00:00.000Z' };
    expect(save(fields({ ...toRuleDraft(on) }, on))).toMatch(/ disabled=/);
    expect(save(fields({ ...toRuleDraft(on), enabled: false }, on))).not.toMatch(/ disabled=/);
  });
  it('lists the newest enquiries with their type and what the auto-reply did', () => {
    const html = view(settings({ recent: [
      { id: '1', queryType: 'B', queryTime: '2026-12-20T09:00:00.000Z', senderName: 'Asha', productName: 'Steel pipe', followupStatus: 'skipped', followupReason: 'no_phone' },
      { id: '2', queryType: 'NEW', queryTime: null, senderName: null, productName: null, followupStatus: null, followupReason: null },
    ] }));
    for (const text of ['Buy-lead', 'Asha', 'Steel pipe', messages.Indiamart.followup.reason.no_phone, 'Not given', 'Other']) expect(html.toLowerCase()).toContain(text.toLowerCase());
  });
  it('lists the enquiries without a contact with a Delete button each, and nothing when there are none', async () => {
    const lead = { id: 'l1', receivedAt: '2026-12-20T09:00:00.000Z', senderName: 'Asha', senderPhone: null, senderEmail: 'asha@example.invalid', senderCompany: null, productName: 'Steel pipe' };
    const list = (page: React.ComponentProps<typeof UnlinkedEnquiriesView>['page']) => render(
      <UnlinkedEnquiriesView page={page} busy={false} when={(iso) => iso} onDelete={vi.fn()} onOlder={vi.fn()} />);
    expect(list({ leads: [], next: null })).toBe('');
    const html = list({ leads: [lead], next: 'l1' });
    for (const text of ['Enquiries without a contact', 'asha@example.invalid', 'aria-label="Delete the enquiry of Asha"', 'Show older']) expect(html).toContain(text);
    expect(list({ leads: [lead], next: null })).not.toContain('Show older');
    h.fetch.mockResolvedValueOnce(Response.json({ deleted: true }));
    expect(await deleteEnquiry('l1')).toBe(true);
    expect(h.fetch).toHaveBeenCalledWith('/api/integrations/indiamart/leads/l1', { method: 'DELETE' });
    h.fetch.mockResolvedValueOnce(new Response('{}', { status: 500 }));
    expect(await deleteEnquiry('l1')).toBe(false);
    h.fetch.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    expect(await loadUnlinkedEnquiries('l1')).toBeNull();
  });
});
