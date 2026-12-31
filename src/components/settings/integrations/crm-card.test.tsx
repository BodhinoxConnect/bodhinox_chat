// The CRM card: hidden while the route answers 404, its states for an admin and a member, the question before connecting, and the log rows.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn(), confirm: vi.fn(), buttons: [] as { children: unknown; onClick?: () => void }[],
  switches: [] as { 'aria-label'?: string; onCheckedChange?: (on: boolean) => void }[] }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<typeof import('@/lib/auth/client')>()), authFetch: h.fetch }));
vi.mock('@/components/ui/confirm-dialog', async (original) => ({ ...(await original<typeof import('@/components/ui/confirm-dialog')>()), useConfirm: () => h.confirm }));
// Static markup takes no clicks, so the buttons' handlers are kept here.
vi.mock('@/components/ui/button', async (original) => ({
  ...(await original<typeof import('@/components/ui/button')>()),
  Button: (props: { children: React.ReactNode; onClick?: () => void }) => { h.buttons.push(props); return <button type="button">{props.children}</button>; },
}));
vi.mock('@/components/ui/switch', async (original) => ({
  ...(await original<typeof import('@/components/ui/switch')>()),
  Switch: (props: { 'aria-label'?: string; checked?: boolean; onCheckedChange?: (on: boolean) => void }) => {
    h.switches.push(props);
    return <button type="button" role="switch" aria-checked={props.checked} aria-label={props['aria-label']} />;
  },
}));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), usePathname: () => '/settings', useSearchParams: () => new URLSearchParams(),
}));

import { CRM_ERROR_CODES, CRM_LOG_CODES, CRM_LOG_STATUSES, CRM_SYNC_KINDS, type CrmConnectionDto, type CrmLogRow, type CrmProviderDto } from '@/lib/integrations/crm/providers';
import { connectOptions, CrmCard, loadCrmConnections } from './crm-card';
import { CrmSalesforceOptions } from './crm-salesforce-options';
import { salesforceOptionsOf } from '@/lib/integrations/crm/salesforce/choices';
import { CrmLogItem } from './crm-sync-log';

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'));
const render = (node: React.ReactNode, locale = 'en') => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const SETTINGS = { external_label: '4242', push_new_contacts: true, field_map: [], display_fields: [], chat_link_field: null, chat_link_ready: true, last_error_code: null, last_synced_at: '2026-12-18T05:00:00.000Z' };
const entry = (connection: Partial<CrmConnectionDto> | null, available = true): CrmProviderDto => ({
  provider: 'hubspot', available, connection: connection && { status: 'active', connected_at: '2026-12-17T05:00:00.000Z', settings: SETTINGS, ...connection },
});
const card = (value: CrmProviderDto, canEdit = true) => render(<CrmCard providers={[value]} canEdit={canEdit} onChanged={() => {}} />);

beforeEach(() => { h.fetch.mockReset(); h.confirm.mockReset(); h.buttons = []; h.switches = []; });
afterEach(() => vi.unstubAllGlobals());

describe('CRM card', () => {
  it('reads a 404 (switched off), an error and a failed request as nothing to show', async () => {
    h.fetch.mockResolvedValueOnce(new Response('{}', { status: 404 }));
    expect(await loadCrmConnections()).toBeNull();
    h.fetch.mockResolvedValueOnce(new Response('{}', { status: 500 }));
    expect(await loadCrmConnections()).toBeNull();
    h.fetch.mockRejectedValueOnce(new Error('offline'));
    expect(await loadCrmConnections()).toBeNull();
    h.fetch.mockResolvedValueOnce(Response.json({ providers: [entry(null)] }));
    expect(await loadCrmConnections()).toEqual([entry(null)]);
  });

  it('shows Connect, or the connection with its settings, or what needs attention', () => {
    const off = card(entry(null));
    expect(off).toContain('>Connect</button>');
    expect(off).not.toMatch(/Send new contacts|View log/);
    const on = card(entry({}));
    for (const text of ['Connected to 4242', 'Last sent', 'Send new contacts', 'Choose fields', 'View log']) expect(on).toContain(text);
    expect(on).not.toContain('>Connect</button>');
    const bad = card(entry({ status: 'token_invalid' }));
    for (const text of ['Needs attention', 'Reconnect</button>', 'no longer accepts this sign-in']) expect(bad).toContain(text);
    expect(bad).not.toContain('Choose fields');
    const stopped = card(entry({}, false));
    expect(stopped).toContain('HubSpot is switched off on this server');
    expect(stopped).not.toMatch(/Connect<\/button>|Choose fields/);
  });

  it('a member sees the status only', () => {
    const html = card(entry({ settings: null }), false);
    expect(html).toContain('Connected');
    expect(html).toContain('Only admins can change this');
    expect(html).not.toMatch(/<button|Send new contacts|View log|4242/);
  });

  it('asks before connecting and goes to HubSpot only after a yes', async () => {
    const assign = vi.fn();
    vi.stubGlobal('window', { location: { assign } });
    card(entry(null));
    const connect = h.buttons.find((b) => JSON.stringify(b.children).includes('Connect'))!.onClick!;
    h.confirm.mockResolvedValueOnce(false);
    connect();
    await vi.waitFor(() => expect(h.confirm).toHaveBeenCalledTimes(1));
    expect(h.confirm.mock.calls[0][0]).toMatchObject({ title: 'Connect HubSpot?' });
    expect(h.confirm.mock.calls[0][0].body).toContain('name, phone, email, company, city and the fields you choose');
    await Promise.resolve();
    expect(h.fetch).not.toHaveBeenCalled();
    h.confirm.mockResolvedValueOnce(true);
    h.fetch.mockResolvedValueOnce(Response.json({ url: 'https://app.hubspot.com/oauth/authorize?x=1' }));
    connect();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('https://app.hubspot.com/oauth/authorize?x=1'));
  });

  describe('Salesforce', () => {
    const sf = (connection: Partial<CrmConnectionDto> | null): CrmProviderDto => ({ ...entry(connection), provider: 'salesforce' });
    type Question = { body: React.ReactElement<{ children: [string, React.ReactElement<React.ComponentProps<typeof CrmSalesforceOptions>>] }> };
    const start = async (value: CrmProviderDto, label: string) => {
      const assign = vi.fn();
      vi.stubGlobal('window', { location: { assign } });
      card(value);
      const before = h.confirm.mock.calls.length;
      h.fetch.mockResolvedValueOnce(Response.json({ url: 'https://login.salesforce.com/x' }));
      h.buttons.find((b) => JSON.stringify(b.children).includes(label))!.onClick!();
      await vi.waitFor(() => expect(h.confirm.mock.calls.length).toBe(before + 1));
      await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('https://login.salesforce.com/x'));
      const [path, init] = h.fetch.mock.calls.at(-1)!;
      return { path, body: JSON.parse(init.body) };
    };

    it('asks where to sign in and what to add, and sends the choices', async () => {
      h.confirm.mockResolvedValueOnce(true);
      expect(await start(sf(null), 'Connect')).toEqual({ path: '/api/integrations/crm/salesforce/connect', body: { options: { environment: 'production', create_as: 'lead' } } });
      const html = render(h.confirm.mock.calls[0][0].body);
      for (const text of ['Where do you sign in?', 'Sandbox', 'Add new people as', 'created without an account', 'may need to allow the Bodhinox Connect app']) expect(html).toContain(text);
      expect(html).not.toContain('another organisation');
      h.buttons = [];
      h.confirm.mockImplementationOnce(async (question: Question) => {
        question.body.props.children[1].props.onChange({ environment: 'sandbox', create_as: 'contact' });
        return true;
      });
      expect((await start(sf(null), 'Connect')).body).toEqual({ options: { environment: 'sandbox', create_as: 'contact' } });
    });

    it('shows the stored choices and starts from them', () => {
      const provider_options = { environment: 'sandbox', create_as: 'contact' };
      const html = card(sf({ settings: { ...SETTINGS, external_label: 'acme--uat.sandbox', provider_options } }));
      for (const text of ['Connected to acme--uat.sandbox', '>Sandbox<', '>Contacts<']) expect(html).toContain(text);
      expect(salesforceOptionsOf(provider_options)).toEqual(provider_options);
      const options = render(<CrmSalesforceOptions initial={salesforceOptionsOf(provider_options)} onChange={() => {}} />);
      expect([...options.matchAll(/<input[^>]*checked=""[^>]*>/g)].map(([tag]) => /value="(\w+)"/.exec(tag)![1])).toEqual(['sandbox', 'contact']);
    });

    it('warns on a connected workspace that another organisation or object loses what is stored', async () => {
      h.confirm.mockResolvedValueOnce(false);
      card(sf({ status: 'token_invalid' }));
      h.buttons.find((b) => [b.children].flat().includes('Reconnect'))!.onClick!();
      await vi.waitFor(() => expect(h.confirm).toHaveBeenCalledTimes(1));
      const html = render(h.confirm.mock.calls[0][0].body);
      for (const text of ['another organisation, including a sandbox, removes the current record links', 'clears the chosen fields']) expect(html).toContain(text);
    });

    it('HubSpot asks nothing more', async () => {
      h.confirm.mockResolvedValueOnce(false);
      card(entry(null));
      h.buttons.find((b) => JSON.stringify(b.children).includes('Connect'))!.onClick!();
      await vi.waitFor(() => expect(h.confirm).toHaveBeenCalledTimes(1));
      expect(typeof h.confirm.mock.calls[0][0].body).toBe('string');
    });
  });

  it('tells the admin to check HubSpot before retrying an unclear one', () => {
    const row: CrmLogRow = { id: 'l1', kind: 'contact_push', status: 'unknown', code: 'outcome_unknown', contact: { id: 'c1', name: 'Asha' }, record_url: null,
      created_at: '2026-12-18T05:00:00.000Z', updated_at: '2026-12-18T05:00:00.000Z', can_retry: true };
    const item = (over: Partial<CrmLogRow> = {}) => render(<CrmLogItem row={{ ...row, ...over }} provider="hubspot" busy={false} onRetry={() => {}} />);
    expect(item()).toContain('Not sure it arrived. Check HubSpot before trying again.');
    expect(item()).toContain('Try again</button>');
    const done = item({ status: 'done', code: 'created', can_retry: false, record_url: 'https://app.hubspot.com/contacts/1/record/0-1/2', contact: null });
    for (const text of ['Added', 'Deleted contact', 'Open in HubSpot', 'rel="noopener noreferrer"']) expect(done).toContain(text);
    expect(done).not.toContain('Try again');
  });

  it.each(['en', 'es', 'ko', 'pt', 'hi'])('has a text for every code, status and kind (%s)', (locale) => {
    const { errors, codes, statuses, kinds } = messages(locale).Crm;
    expect(Object.keys(errors).sort()).toEqual([...CRM_ERROR_CODES, 'generic'].sort());
    expect(Object.keys(codes).sort()).toEqual([...CRM_LOG_CODES, 'other'].sort());
    expect(Object.keys(statuses).sort()).toEqual([...CRM_LOG_STATUSES].sort());
    expect(Object.keys(kinds).sort()).toEqual([...CRM_SYNC_KINDS].sort());
  });
});

describe('CRM card chat log (v2.1-i)', () => {
  const chatLog = { log_chats: false, log_ai_summaries: true };
  const toggle = (label: string) => h.switches.find((s) => s['aria-label'] === label)!.onCheckedChange!;

  it('hides the two switches without settings.chat_log, and while the connection needs attention', () => {
    expect(card(entry({}))).not.toMatch(/Log chats when resolved|Send AI hand-over summaries/);
    expect(card(entry({ status: 'token_invalid', settings: { ...SETTINGS, chat_log: chatLog } }))).not.toContain('Log chats when resolved');
    const html = card(entry({ settings: { ...SETTINGS, chat_log: chatLog } }));
    for (const text of ['Log chats when resolved', 'Send AI hand-over summaries', 'linked HubSpot record']) expect(html).toContain(text);
  });

  it('asks before turning one on, and sends nothing after a no', async () => {
    card(entry({ settings: { ...SETTINGS, chat_log: chatLog } }));
    h.confirm.mockResolvedValueOnce(false);
    toggle('Log chats when resolved')(true);
    await vi.waitFor(() => expect(h.confirm).toHaveBeenCalledTimes(1));
    expect(h.confirm.mock.calls[0][0]).toMatchObject({ title: 'Send message text to HubSpot?' });
    expect(h.confirm.mock.calls[0][0].body).toContain('no internal notes');
    await Promise.resolve();
    expect(h.fetch).not.toHaveBeenCalled();
    h.confirm.mockResolvedValueOnce(true);
    h.fetch.mockResolvedValueOnce(Response.json({}));
    toggle('Log chats when resolved')(true);
    await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(1));
    expect(h.fetch.mock.calls[0][0]).toBe('/api/integrations/crm/hubspot');
    expect(JSON.parse(h.fetch.mock.calls[0][1].body)).toEqual({ log_chats: true });
  });

  it('turns one off without asking', async () => {
    card(entry({ settings: { ...SETTINGS, chat_log: chatLog } }));
    h.fetch.mockResolvedValueOnce(Response.json({}));
    toggle('Send AI hand-over summaries')(false);
    await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(1));
    expect(h.confirm).not.toHaveBeenCalled();
    expect(JSON.parse(h.fetch.mock.calls[0][1].body)).toEqual({ log_ai_summaries: false });
  });
});

describe('CRM card call log (v2.1-j)', () => {
  const callLog = { log_calls: false, call_recording_links: false };
  const find = (label: string) => h.switches.find((s) => s['aria-label'] === label) as { disabled?: boolean; onCheckedChange: (on: boolean) => void };

  it('hides the two switches without settings.call_log, and while the connection needs attention', () => {
    expect(card(entry({}))).not.toMatch(/Log WhatsApp calls|Add a recording link/);
    expect(card(entry({ status: 'token_invalid', settings: { ...SETTINGS, call_log: callLog } }))).not.toContain('Log WhatsApp calls');
    const html = card(entry({ settings: { ...SETTINGS, call_log: callLog } }));
    for (const text of ['Log WhatsApp calls', 'Add a recording link', 'No audio or transcript']) expect(html).toContain(text);
  });

  it('keeps the recording switch disabled while calls are not logged', () => {
    card(entry({ settings: { ...SETTINGS, call_log: callLog } }));
    expect(find('Add a recording link').disabled).toBe(true);
    h.switches = [];
    card(entry({ settings: { ...SETTINGS, call_log: { log_calls: true, call_recording_links: false } } }));
    expect(find('Add a recording link').disabled).toBe(false);
  });

  it('sends the one field without asking', async () => {
    card(entry({ settings: { ...SETTINGS, call_log: callLog } }));
    h.fetch.mockResolvedValueOnce(Response.json({}));
    find('Log WhatsApp calls').onCheckedChange(true);
    await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(1));
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.fetch.mock.calls[0][0]).toBe('/api/integrations/crm/hubspot');
    expect(h.fetch.mock.calls[0][1].method).toBe('PATCH');
    expect(JSON.parse(h.fetch.mock.calls[0][1].body)).toEqual({ log_calls: true });
  });
});

describe('Connect choices (v2.1-k)', () => {
  it('asks Zoho for the change access only when the connection already holds it; other CRMs send no chat-link choice', () => {
    expect(connectOptions('zoho', null, null)).toBeNull();
    expect(connectOptions('zoho', null, { chat_link_ready: false })).toBeNull();
    expect(connectOptions('zoho', null, { chat_link_ready: true })).toEqual({ chat_link: true });
    expect(connectOptions('hubspot', null, { chat_link_ready: true })).toBeNull();
    expect(connectOptions('salesforce', { environment: 'production', create_as: 'lead' }, { chat_link_ready: true }))
      .toEqual({ environment: 'production', create_as: 'lead' });
  });
});

describe('CRM card later changes and existing contacts (left-b)', () => {
  const backfill = { push_contact_changes: false, changes_ready: true };
  const find = () => h.switches.find((s) => s['aria-label'] === 'Send later changes') as { disabled?: boolean; onCheckedChange: (on: boolean) => void };
  const show = (over = {}) => { h.switches = []; return card(entry({ settings: { ...SETTINGS, backfill: { ...backfill, ...over } } })); };

  it('shows nothing new without settings.backfill, or while the connection needs attention', () => {
    const texts = /Send later changes|Send existing contacts/;
    expect(card(entry({}))).not.toMatch(texts);
    expect(card(entry({ status: 'token_invalid', settings: { ...SETTINGS, backfill } }))).not.toMatch(texts);
    const html = show();
    for (const text of ['Send later changes', 'Send existing contacts']) expect(html).toContain(text);
  });

  it('asks before turning later changes on, and not before turning them off', async () => {
    show();
    h.confirm.mockResolvedValueOnce(false);
    find().onCheckedChange(true);
    await vi.waitFor(() => expect(h.confirm).toHaveBeenCalledTimes(1));
    expect(h.confirm.mock.calls[0][0].title).toBe('Send later changes to HubSpot?');
    expect(h.confirm.mock.calls[0][0].body).toContain('name, phone, email, company or city');
    await Promise.resolve();
    expect(h.fetch).not.toHaveBeenCalled();
    show({ push_contact_changes: true });
    h.fetch.mockResolvedValueOnce(Response.json({}));
    find().onCheckedChange(false);
    await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(1));
    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.fetch.mock.calls[0][1].body)).toEqual({ push_contact_changes: false });
  });

  it('cannot be turned on without the change access, but can be turned off', () => {
    expect(show({ changes_ready: false })).toContain('without the access to change a record');
    expect(find().disabled).toBe(true);
    show({ changes_ready: false, push_contact_changes: true });
    expect(find().disabled).toBe(false);
  });
});

describe('the fields the AI may propose, and its updates in the log (v3.4-e)', () => {
  const texts = messages('en').Crm.aiFields;
  const field = { name: 'size', label: 'Team size', type: 'text' as const, objects: ['contact'], when: '', auto: false };

  it('shows the row only while the server sends the list, and where to allow changing a record', () => {
    expect(card(entry({}))).not.toContain(texts.title);
    expect(card(entry({ settings: { ...SETTINGS, ai_write_fields: [field] } }))).toContain('1 of 10 fields');
    expect(card(entry({ status: 'token_invalid', settings: { ...SETTINGS, ai_write_fields: [field] } }))).not.toContain(texts.title);
    const noAccess = card(entry({ settings: { ...SETTINGS, chat_link_ready: false, ai_write_fields: [] } }));
    expect(noAccess).toContain(texts.title);
    expect(noAccess).not.toContain('0 of 10 fields');
    expect(noAccess).toContain('without the access to change a record');
  });

  it('an AI update has no Try again; an unclear one leads to Needs review', () => {
    const item = (over: Partial<CrmLogRow>) => render(<CrmLogItem provider="hubspot" busy={false} onRetry={() => {}} row={{
      id: '1', kind: 'ai_update', status: 'done', code: null, contact: { id: 'c1', name: 'Asha' }, record_url: null, can_retry: false, updated_at: '2027-04-22T05:00:00.000Z', ...over } as CrmLogRow} />);
    expect(item({})).toContain('AI update');
    expect(item({ status: 'failed', code: 'not_listed' })).toContain(messages('en').Crm.proposals.codes.not_listed);
    const unclear = item({ status: 'unknown', code: 'outcome_unknown' });
    expect(unclear).toContain('href="/settings?tab=needs-review"');
    expect(unclear).not.toContain('before trying again');
    expect(unclear).not.toContain('<button');
    expect(item({ kind: 'contact_push', status: 'unknown' })).toContain('before trying again');
  });
});
