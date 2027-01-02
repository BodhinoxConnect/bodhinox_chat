// The CleverTap card (backlog 276): hidden until the route answers, connecting, the states, what goes out, the webhook with its secret shown
// once, and what the question before disconnecting says.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<typeof import('@/lib/auth/client')>()), authFetch: h.fetch }));
vi.mock('@/components/ui/confirm-dialog', async (original) => ({ ...(await original<typeof import('@/components/ui/confirm-dialog')>()), useConfirm: () => vi.fn() }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: 'Asia/Kolkata' }) }));
vi.mock('@/components/billing/feature-locked', () => ({ FeatureLocked: ({ feature }: { feature: string }) => <i data-locked={feature} /> }));

import { CLEVERTAP_ERROR_CODES, CLEVERTAP_RECEIPT_REASONS, CLEVERTAP_REGIONS } from '@/lib/integrations/clevertap/config';
import type { ClevertapConnectionDto, ClevertapSettings } from '@/lib/integrations/clevertap/connection';
import { ClevertapCard, ClevertapCardView, DisconnectText, loadClevertapSettings, sendClevertapChange } from './clevertap-card';

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'));
const en = messages('en');
const render = (node: React.ReactNode, locale = 'en') => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={locale === 'en' ? en : messages(locale)} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>)
  .replace(/&#x27;/g, "'").replace(/&quot;/g, '"');
const connection = (over: Partial<ClevertapConnectionDto> = {}): ClevertapConnectionDto => ({
  status: 'active', region: 'in1', project_id: 'W9R-486-4W5Z', webhook_url: 'https://crm.test/api/hooks/clevertap/k', fields: ['name', 'phone'], events: ['order'],
  take_opt_outs: false, backfill_running: false, backfilled_at: null, last_pushed_at: null, last_received_at: null, last_error_code: null,
  refused_count: 0, waiting: 0, unclear: 0, deletions: 0, deletions_refused: 0, ...over,
});
const view = (settings: ClevertapSettings, { secret = null, allowed = true, locale = 'en' }: { secret?: string | null; allowed?: boolean; locale?: string } = {}) => render(
  <ClevertapCardView settings={settings} secret={secret} busy={false} webhookAllowed={allowed} onConnect={vi.fn()} onSave={vi.fn()} onSendAll={vi.fn()}
    onRenew={vi.fn()} onSecretDone={vi.fn()} onDisconnect={vi.fn()} />, locale);
const of = (over: Partial<ClevertapConnectionDto> = {}): ClevertapSettings => ({ connection: connection(over), receipts: [] });
const button = (html: string, text: string) => [...html.matchAll(/<button[^>]*>(?:(?!<\/button>).)*<\/button>/g)].map((m) => m[0]).filter((b) => b.includes(text)).pop()!;

beforeEach(() => h.fetch.mockReset());

describe('CleverTap card', () => {
  it('shows nothing until the route answered with 200', async () => {
    expect(render(<ClevertapCard />)).toBe('');
    for (const status of [404, 403]) {
      h.fetch.mockResolvedValueOnce(new Response('{}', { status }));
      expect(await loadClevertapSettings()).toBeUndefined();
    }
    h.fetch.mockRejectedValueOnce(new TypeError('offline'));
    expect(await loadClevertapSettings()).toBeUndefined();
  });

  it('asks for region, project ID and passcode, and shows nothing else yet', () => {
    const html = view({ connection: null, receipts: [] });
    for (const text of ['Region', 'Project ID', 'Test and connect']) expect(html).toContain(text);
    const passcode = html.match(/<input[^>]*id="clevertap-passcode"[^>]*>/)![0];
    expect(passcode).toContain('type="password"');
    expect(passcode).toContain('value=""');
    expect(button(html, 'Test and connect')).toMatch(/ disabled=/);
    for (const text of ['What goes out', 'Webhook from CleverTap', 'Last sent']) expect(html).not.toContain(text);
  });

  it('sends a change as JSON, and turns a refusal into a code', async () => {
    h.fetch.mockResolvedValueOnce(Response.json({ settings: of(), secret: 'bct_x' }));
    expect(await sendClevertapChange('', 'POST', { region: 'in1' })).toEqual({ ok: true, settings: of(), secret: 'bct_x' });
    expect(h.fetch).toHaveBeenCalledWith('/api/integrations/clevertap', expect.objectContaining({ method: 'POST', body: '{"region":"in1"}' }));
    h.fetch.mockResolvedValueOnce(Response.json({ code: 'invalid_key' }, { status: 400 }));
    expect(await sendClevertapChange('', 'POST', {})).toEqual({ ok: false, code: 'invalid_key' });
    h.fetch.mockResolvedValueOnce(Response.json({ error: 'x' }, { status: 403 }));
    expect(await sendClevertapChange('/send-all', 'POST')).toEqual({ ok: false, code: 'forbidden' });
    h.fetch.mockRejectedValueOnce(new TypeError('offline'));
    expect(await sendClevertapChange('', 'DELETE')).toEqual({ ok: false, code: null });
  });

  it('says in plain words how it goes, and asks for the passcode only when it was refused', () => {
    const fine = view(of());
    expect(fine).toContain('Project W9R-486-4W5Z (in1)');
    expect(fine).toContain('Last sent: never');
    expect(fine).not.toContain('clevertap-passcode');
    for (const text of ['Waiting to be sent', 'Refused by CleverTap', 'still to be deleted']) expect(fine).not.toContain(text);
    const html = view(of({ last_error_code: 'busy', waiting: 3, unclear: 2, refused_count: 5, deletions: 4, deletions_refused: 1 }));
    for (const text of ['CleverTap is busy', 'Waiting to be sent: 3', 'not sent again: 2', 'Refused by CleverTap: 5', 'still to be deleted in CleverTap: 3', 'CleverTap refused: 1. Enter a passcode'])
      expect(html).toContain(text);
    const refused = view(of({ status: 'key_invalid', last_error_code: 'key_invalid' }));
    expect(refused).toContain('CleverTap refused the passcode');
    expect(refused).toContain('clevertap-passcode');
    // The project stays; another one is connected after disconnecting.
    expect(refused).not.toContain('clevertap-project-id');
    expect(button(refused, 'Send all contacts')).toMatch(/ disabled=/);
    expect(view(of({ last_error_code: 'something_new' }))).not.toContain('something_new');
  });

  it('ticks what goes out, saves only a change, and does not start "Send all contacts" twice', () => {
    const html = view(of());
    expect(html.match(/role="checkbox"[^>]*aria-checked="true"|aria-checked="true"[^>]*role="checkbox"/g)).toHaveLength(3);
    expect(button(html, 'Save')).toMatch(/ disabled=/);
    expect(button(html, 'Send all contacts')).not.toMatch(/ disabled=/);
    const running = view(of({ backfill_running: true }));
    expect(button(running, 'Send all contacts')).toMatch(/ disabled=/);
    expect(running).toContain('Contacts are being sent.');
  });

  it('shows the webhook secret only when it was just made, and the opt-out warning always', () => {
    const html = view(of());
    for (const text of ['https://crm.test/api/hooks/clevertap/k', 'x-bodhinox-secret', 'bodhinox_tag', 'bodhinox_flow', 'It was shown once', 'this can opt out many contacts at once'])
      expect(html).toContain(text);
    expect(html).toMatch(/<span[^>]*role="switch"[^>]*aria-checked="false"|<span[^>]*aria-checked="false"[^>]*role="switch"|<button[^>]*role="switch"[^>]*aria-checked="false"/);
    const made = view(of(), { secret: 'bct_secret' });
    expect(made).toContain('bct_secret');
    expect(made).toContain('not shown again');
    expect(made).not.toContain('It was shown once');
  });

  it('says it where the plan has no API access', () => {
    expect(view(of())).not.toContain('data-locked');
    const html = view(of(), { allowed: false });
    expect(html).toContain('data-locked="api_access"');
    expect(html).toContain('calls from CleverTap change nothing here');
  });

  it('tells before disconnecting how many delete requests are dropped, and whether waiting or a passcode helps', () => {
    const text = (over: Partial<ClevertapConnectionDto>) => render(<DisconnectText connection={connection(over)} />);
    expect(text({})).not.toContain('Delete requests');
    const waiting = text({ deletions: 2 });
    expect(waiting).toContain('not accepted yet: 2');
    expect(waiting).toContain('We recommend waiting');
    expect(waiting).not.toContain('recommend entering a passcode');
    // One of them needs a better passcode, which comes before waiting.
    const both = text({ deletions: 3, deletions_refused: 1 });
    expect(both).not.toContain('We recommend waiting');
    expect(both).toContain('recommend entering a passcode');
    // Nothing is sent with a refused passcode, so waiting would not help.
    const refused = text({ status: 'key_invalid', deletions: 2 });
    expect(refused).not.toContain('We recommend waiting');
    expect(refused).toContain('recommend entering a passcode');
  });

  it.each(['en', 'es', 'ko', 'pt', 'hi', 'bn', 'ta', 'te', 'mr', 'gu', 'kn', 'ml', 'pa'])('has words for every error, region and reason (%s)', (locale) => {
    const all = messages(locale);
    for (const code of CLEVERTAP_ERROR_CODES) expect(all.Clevertap.errors[code]).toBeTruthy();
    const html = view({ connection: connection(), receipts: CLEVERTAP_RECEIPT_REASONS.map((reason) => ({ id: reason, status: 'skipped', reason, received_at: '2027-01-02T10:00:00.000Z' })) }, { locale });
    for (const reason of CLEVERTAP_RECEIPT_REASONS) expect(html).toContain(all.Clevertap.reasons[reason] ?? all.IncomingHooks.reasons[reason]);
    expect(html).not.toMatch(/Clevertap\.|IncomingHooks\./);
    expect(CLEVERTAP_REGIONS).toHaveLength(6);
  });
});
