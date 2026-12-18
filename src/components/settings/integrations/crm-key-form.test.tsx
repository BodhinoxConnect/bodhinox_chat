// The key form (v2.1-g): never filled in, asks before sending, and what stays in the fields afterwards.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<typeof import('@/lib/auth/client')>()), authFetch: h.fetch }));
vi.mock('@/components/ui/confirm-dialog', async (original) => ({ ...(await original<typeof import('@/components/ui/confirm-dialog')>()), useConfirm: () => vi.fn() }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), usePathname: () => '/settings', useSearchParams: () => new URLSearchParams(),
}));

import type { CrmConnectionStatus, CrmProviderDto } from '@/lib/integrations/crm/providers';
import { CrmCard } from './crm-card';
import { CrmKeyForm, keysAfter, NO_KEYS, submitCrmKeys } from './crm-key-form';

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={JSON.parse(readFileSync('messages/en.json', 'utf8'))} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const form = (status: CrmConnectionStatus | null) => render(<CrmKeyForm provider="leadsquared" status={status} onConnected={() => {}} />);
const card = (status: CrmConnectionStatus | null, canEdit = true, available = true) => {
  const entry: CrmProviderDto = { provider: 'leadsquared', available, connection: status && { status, connected_at: '2026-12-17T05:00:00.000Z',
    settings: canEdit ? { external_label: 'Asha Homes', push_new_contacts: true, field_map: [], display_fields: [], chat_link_field: null, chat_link_ready: true, last_error_code: null, last_synced_at: null } : null } };
  return render(<CrmCard providers={[entry]} canEdit={canEdit} onChanged={() => {}} />);
};
const KEYS = { host: ' api-in21.leadsquared.com ', access_key: 'ACCESSKEY1', secret_key: 'SECRETKEY1', activity_code: '' };

beforeEach(() => h.fetch.mockReset());

describe('CRM key form', () => {
  it('starts empty with both keys hidden, and cannot be sent yet', () => {
    const html = form(null);
    const inputs = html.match(/<input[^>]*>/g)!;
    expect(inputs).toHaveLength(4);
    for (const input of inputs) expect(input).toContain('value=""');
    expect(inputs.filter((i) => i.includes('type="password"') && /autocomplete="new-password"/i.test(i))).toHaveLength(2);
    expect(html).toContain('Test and connect');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>/);
  });
  it('warns about the links when keys are replaced', () => {
    expect(form('token_invalid')).toContain('clear the links and the log');
    expect(form('token_invalid')).toContain('Test and replace keys');
  });
  it('the card shows it to admins: open without a working connection, folded with one, and not at all when switched off', () => {
    expect(card(null)).toContain('Secret key');
    expect(card('token_invalid')).toContain('Secret key');
    expect(card('active')).toContain('Replace keys');
    expect(card('active')).not.toContain('Secret key');
    expect(card('active', true, false)).not.toContain('Replace keys');
    for (const status of [null, 'active', 'token_invalid'] as const) expect(card(status, false)).not.toMatch(/<input|Replace keys|Secret key/);
  });
  it('sends nothing without a yes', async () => {
    expect(await submitCrmKeys('leadsquared', KEYS, async () => { expect(h.fetch).not.toHaveBeenCalled(); return false; })).toBe('cancelled');
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it('sends the keys once in the body, and reports the refusal code', async () => {
    h.fetch.mockResolvedValueOnce(Response.json({ connected: true }));
    expect(await submitCrmKeys('leadsquared', KEYS, async () => true)).toBe('connected');
    const [url, init] = h.fetch.mock.calls[0];
    expect(url).toBe('/api/integrations/crm/leadsquared/connect');
    expect(JSON.parse(init.body)).toEqual({ ...KEYS, host: 'api-in21.leadsquared.com' });
    h.fetch.mockResolvedValueOnce(Response.json({ code: 'invalid_keys' }, { status: 400 }));
    expect(await submitCrmKeys('leadsquared', KEYS, async () => true)).toEqual({ refused: 'invalid_keys' });
    h.fetch.mockRejectedValueOnce(new Error('offline'));
    expect(await submitCrmKeys('leadsquared', KEYS, async () => true)).toEqual({ refused: null });
  });
  it('clears everything once connected and only the secret key after a refusal', () => {
    expect(keysAfter(KEYS, true)).toEqual(NO_KEYS);
    expect(keysAfter(KEYS, false)).toEqual({ ...KEYS, secret_key: '' });
  });
});
