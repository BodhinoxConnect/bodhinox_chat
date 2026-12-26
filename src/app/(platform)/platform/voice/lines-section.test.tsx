// The tab Lines (ca3-b): what each role sees and may press, customer text kept apart, and the forms sent for real: one request for two clicks,
// a second question before an existing link or the rent price changes, and a clear sentence for every refusal. All ids are invented.
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The forms are called without a page, so React's state is then a list kept here between renders.
const h = vi.hoisted(() => ({ cells: null as null | unknown[], at: 0, fetch: vi.fn() }));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  const cell = (first: () => unknown) => { const at = h.at++; if (!(at in h.cells!)) h.cells![at] = first(); return at; };
  const useState = (initial: unknown) => {
    if (!h.cells) return react.useState(initial);
    const at = cell(() => (typeof initial === 'function' ? initial() : initial));
    return [h.cells[at], (next: unknown) => { h.cells![at] = next; }];
  };
  const useRef = (initial: unknown) => (h.cells ? h.cells[cell(() => ({ current: initial }))] : react.useRef(initial));
  // Only the role is read from a context here: none, so no part of the page that needs one is drawn.
  const useContext = (context: Parameters<typeof react.useContext>[0]) => (h.cells ? null : react.useContext(context));
  return { ...react, default: { ...react, useState, useRef, useContext }, useState, useRef, useContext };
});
vi.mock('next-intl', async (original) => {
  const intl = await original<typeof import('next-intl')>();
  const messages = (await import('../../../../../messages/en.json')).default;
  return { ...intl, useFormatter: () => (h.cells ? intl.createFormatter({ locale: 'en', timeZone: 'UTC' }) : intl.useFormatter()),
    useTranslations: (namespace: string) => (h.cells ? intl.createTranslator({ locale: 'en', messages, namespace: namespace as 'Platform', onError: (error) => { throw error; } })
      : intl.useTranslations(namespace)) };
});
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));

import en from '../../../../../messages/en.json';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import type { PlatformRole } from '@/lib/platform/permissions';
import type { PlatformVoiceLine, PlatformVoiceLineRequest, PlatformVoiceLines, PlatformVoiceProvider } from '@/types/platform';
import { PlatformRoleProvider } from '../../_components/platform-role';
import { Button } from '@/components/ui/button';
import { LineDialog, LineFieldset, LinesView, STEPS, type LineAction } from './lines-section';
import { PriceForm } from './price-section';

const TEXTS = en.Platform.voice.lines;
const ACCOUNT = '11111111-1111-4111-8111-111111111111', REASON = 'Agreed with the customer';
const PROVIDER: PlatformVoiceProvider = { subaccountId: 'SATEST0001', complianceId: 'CATEST0001', kycStatus: 'submitted', checkedAt: '2026-12-23T09:00:00.000Z', lastError: null };
const request = (over: Partial<PlatformVoiceLineRequest> = {}): PlatformVoiceLineRequest => ({ id: 'r1', accountId: ACCOUNT, accountName: 'Acme', status: 'checking', label: 'Front desk',
  legalName: 'Test Traders', documentType: 'gst', area: '080', reasonCode: null, createdAt: '2026-12-20T09:00:00.000Z', closedAt: null, provider: PROVIDER, ...over });
const line = (over: Partial<PlatformVoiceLine> = {}): PlatformVoiceLine => ({ id: 'l1', accountId: ACCOUNT, accountName: 'Acme', label: 'Front desk', last4: '0042', status: 'active',
  fallback: 'message', forwardAllowed: false, releaseRequestedAt: null, rentPaidTo: '2027-01-15', createdAt: '2026-12-20T09:00:00.000Z', deletedAt: null, provider: PROVIDER,
  declaration: null, ...over });
function view(data: Partial<PlatformVoiceLines>, role: PlatformRole = 'super_admin') {
  h.cells = null;
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Kolkata" now={new Date('2026-12-23T10:00:00Z')} onError={(error) => { throw error; }}>
      <PlatformRoleProvider role={role}><LinesView data={{ linesOn: true, requests: [], lines: [], ...data }} onAction={() => {}} /></PlatformRoleProvider>
    </NextIntlClientProvider>);
}
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)</g)].map((m) => m[1]);

describe('the list', () => {
  it('offers at each step what the database allows, and says what comes next', () => {
    const shown = (over: Partial<PlatformVoiceLineRequest>) => buttons(view({ requests: [request(over)] }));
    const { checking, recheck, needs_customer, setReason, rejected, changeLink, link } = TEXTS.actions;
    expect(shown({ status: 'submitted', provider: null })).toEqual([checking, rejected, link]);
    expect(shown({ status: 'checking' })).toEqual([needs_customer, rejected, changeLink]);
    expect(shown({ status: 'needs_customer' })).toEqual([recheck, setReason, rejected, changeLink]);
    expect(shown({ status: 'approved' })).toEqual([rejected, changeLink]);
    for (const status of ['connected', 'rejected', 'cancelled'] as const) expect(STEPS[status]).toEqual([]);
    expect(view({ requests: [request({ provider: null })] })).toContain('Without both ids Plivo cannot be asked.');
    expect(view({ requests: [request()] })).toContain('Plivo is asked every hour.');
    const accepted = { ...PROVIDER, kycStatus: 'accepted' } as const;
    expect(view({ requests: [request({ status: 'approved', provider: accepted })] })).toContain('Next: rent the number');
    expect(view({ requests: [request({ status: 'needs_customer' })] })).toContain(TEXTS.reasonMissing);
    expect(view({ requests: [request({ status: 'needs_customer', reasonCode: 'name_mismatch' })] })).toContain(TEXTS.reasons.name_mismatch);
  });

  it('never says to rent a number, or that nothing is to do, while Plivo has not accepted the application', () => {
    const next = (status: 'checking' | 'approved', over: Partial<PlatformVoiceProvider> | null) => view({ requests: [request({ status, provider: over && { ...PROVIDER, ...over } })] });
    for (const html of [...(['unknown', 'draft', 'submitted', 'rejected', 'suspended', 'expired'] as const).map((kycStatus) => next('approved', { kycStatus })),
      ...(['draft', 'suspended', 'expired'] as const).map((kycStatus) => next('checking', { kycStatus })), next('checking', { kycStatus: 'unknown', lastError: 'not_found' })]) {
      expect(html).toContain('It is not accepted, or we have not asked Plivo again yet. Do not rent a number yet.');
      expect(html).not.toContain('Next: rent the number');
      expect(html).not.toContain('Next: nothing');
    }
    for (const provider of [null, { complianceId: null }]) expect(next('approved', provider)).toContain('Without both ids Plivo cannot be asked. Do not rent a number yet.');
  });

  it('a wrong link can be undone after the request is closed', () => {
    const wrong = request({ status: 'rejected', reasonCode: 'not_possible', closedAt: '2026-12-22T09:00:00.000Z' });
    const html = view({ requests: [wrong, request({ id: 'r2', status: 'cancelled', closedAt: '2026-12-22T09:00:00.000Z', provider: null })] });
    expect(html).toContain('SATEST0001');
    expect(buttons(html)).toEqual([TEXTS.actions.changeLink]);
    expect(html).toContain(`aria-label="${TEXTS.actions.changeLink}: Acme, Front desk"`);
    const onAction = vi.fn();
    h.cells = [];
    h.at = 0;
    const button = [...elements(LinesView({ data: { linesOn: true, requests: [wrong], lines: [] }, onAction }))].find((e) => e.type === Button)!;
    (button.props.onClick as () => void)();
    expect(onAction).toHaveBeenCalledWith({ action: 'link', workspace: wrong });
  });

  it('shows the state at Plivo with its last error, the last 4 digits, and the switch that is off', () => {
    const html = view({ linesOn: false, lines: [line({ provider: { ...PROVIDER, kycStatus: 'rejected', lastError: 'not_found' }, releaseRequestedAt: '2026-12-22T09:00:00.000Z' })] });
    for (const text of ['Ends in 0042', 'SATEST0001', 'CATEST0001', TEXTS.kyc.rejected, 'Plivo does not know the application', TEXTS.releaseAsked, 'Jan 15, 2027', 'data-testid="voice-lines-off"'])
      expect(html).toContain(text);
    expect(view({ lines: [line({ fallback: 'forward' })] })).toContain('not tested: callers hear the message');
    expect(view({ lines: [line({ deletedAt: '2026-12-22T09:00:00.000Z' })] })).toContain(TEXTS.removed);
    // Rent ends with the removal, whatever day was paid for.
    expect(view({ lines: [line({ deletedAt: '2026-12-22T09:00:00.000Z' })] })).not.toContain('Jan 15, 2027');
    expect(view({ lines: [line({ rentPaidTo: null })] })).toContain(TEXTS.noRent);
    expect(view({ lines: [line()] })).toContain(`aria-label="${TEXTS.actions.changeLink}: Acme, Ends in 0042"`);
  });

  it('only a super admin can record or withdraw a declaration; support sees it; a removed line can only lose its own', () => {
    const declaration = { declaredOn: '2026-01-05', reference: 'REF-1', recordedByEmail: 'boss@example.test' };
    const { declare, withdraw, changeLink } = TEXTS.actions;
    expect(buttons(view({ lines: [line()] }))).toEqual([changeLink, declare]);
    expect(buttons(view({ lines: [line({ declaration })] }))).toEqual([changeLink, withdraw]);
    expect(buttons(view({ lines: [line({ deletedAt: '2026-12-22T09:00:00.000Z' })] }))).toEqual([changeLink]);
    const support = view({ lines: [line({ declaration })] }, 'support');
    expect(buttons(support)).toEqual([changeLink]);
    expect(support).toContain('REF-1');
    expect(support).not.toContain('href="/platform/billing"');
  });

  it('shows what customers typed as plain text that cannot turn the text around it', () => {
    const html = view({ requests: [request({ label: '<b>x</b>\u202eevil', legalName: 'شركة' }), request({ id: 'r2', status: 'rejected', reasonCode: 'something_new', closedAt: '2026-12-22T09:00:00.000Z' })] });
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;evil</bdi>');
    expect(html).not.toContain('\u202e');
    expect(html).toContain('<bdi>شركة</bdi>');
    expect(html).toContain('Something new');
  });
});

/** Every element of a rendered tree. */
function* elements(node: ReactNode): Generator<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) { for (const child of node) yield* elements(child); return; }
  if (!node || typeof node !== 'object' || !('props' in node)) return;
  const element = node as ReactElement<Record<string, unknown>>;
  yield element;
  yield* elements(element.props.children as ReactNode);
}
const onClose = vi.fn();
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const sent = () => h.fetch.mock.calls.map(([path, init]) => ({ path, ...JSON.parse(init.body) }));
/** Renders the component again on each call, as React would. */
function mount(component: () => ReactNode) {
  h.cells = [];
  return () => {
    h.at = 0;
    const all = [...elements(component())];
    const find = (type: unknown) => all.find((e) => e.type === type)!.props as Record<string, (value?: unknown) => unknown> & Record<string, unknown>;
    return { all, submit: () => find('form').onSubmit({ preventDefault() {} }), fill: (change: object) => find(LineFieldset).onChange(change),
      get ask() { return find(ConfirmDialog) as unknown as { open: boolean; title: string; body: ReactNode; onConfirm: () => Promise<void> }; },
      blocked: () => all.find((e) => e.props.type === 'submit')!.props.disabled };
  };
}
/** The plain texts among the elements. */
const words = (all: ReactElement<Record<string, unknown>>[]) => all.map((e) => e.props.children).filter((text) => typeof text === 'string');
const dialog = (action: LineAction) => mount(() => LineDialog({ action, results: { current: null }, onClose }));

beforeEach(() => { h.fetch.mockReset(); onClose.mockReset(); h.fetch.mockImplementation(async () => answer(200, { changed: true })); });

describe('the forms', () => {
  const settled = () => vi.waitFor(() => expect(onClose).toHaveBeenCalled());

  it('two clicks send one request, with the reason code and the reason', async () => {
    const form = dialog({ action: 'rejected', request: request() });
    form().fill({ reason: REASON });
    expect(form().blocked()).toBe(true);
    form().fill({ code: 'not_possible' });
    expect(form().blocked()).toBe(false);
    const drawn = form();
    drawn.submit();
    drawn.submit();
    await settled();
    expect(sent()).toEqual([{ path: '/api/platform/voice/lines', action: 'request', requestId: 'r1', status: 'rejected', reasonCode: 'not_possible', reason: REASON }]);
    expect(onClose).toHaveBeenCalledWith({ sent: true, message: TEXTS.saved.rejected });
  });

  it('a first link is saved at once, a changed or undone one only after a second question', async () => {
    const first = dialog({ action: 'link', workspace: line({ provider: null }) });
    first().fill({ subaccount: ' SATEST0002 ', reason: REASON });
    first().submit();
    await settled();
    expect(sent()[0]).toEqual({ path: '/api/platform/voice/lines', action: 'link', accountId: ACCOUNT, subaccountId: 'SATEST0002', complianceId: null, reason: REASON });
    expect(onClose).toHaveBeenLastCalledWith({ sent: true, message: 'The link is saved. Linked now: SATEST0002.' });

    const change = dialog({ action: 'link', workspace: request() });
    expect(words(change().all)).toContain('Test Traders');
    change().fill({ reason: REASON });
    expect(change().blocked()).toBe(true); // the same ids as now
    change().fill({ subaccount: 'SATEST0003' });
    change().submit();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(change().ask).toMatchObject({ open: true, title: TEXTS.confirmLink.title });
    const asked = change().ask;
    expect(words([...elements(asked.body)])).toEqual(expect.arrayContaining(['Acme', 'SATEST0001, CATEST0001', 'SATEST0003, CATEST0001']));
    await Promise.all([asked.onConfirm(), asked.onConfirm()]);
    expect(sent().slice(1)).toEqual([expect.objectContaining({ subaccountId: 'SATEST0003', complianceId: 'CATEST0001' })]);

    const undo = dialog({ action: 'link', workspace: line() });
    undo().fill({ subaccount: '', reason: REASON });
    expect(undo().blocked()).toBe(true); // an application needs a sub-account
    undo().fill({ application: '' });
    undo().submit();
    expect(undo().ask.title).toBe(TEXTS.confirmLink.undoTitle);
    await undo().ask.onConfirm();
    expect(sent()[2]).toMatchObject({ subaccountId: null, complianceId: null });
    expect(onClose).toHaveBeenLastCalledWith({ sent: true, message: TEXTS.saved.undo });
  });

  it('rejecting an approved request says that a number may already be rented', () => {
    const shown = (status: 'approved' | 'checking') => words(dialog({ action: 'rejected', request: request({ status }) })().all);
    expect(shown('approved')).toContain(TEXTS.rejectApproved);
    expect(shown('checking')).not.toContain(TEXTS.rejectApproved);
  });

  it('a declaration goes to its own address, and withdrawing sends no date', async () => {
    const declare = dialog({ action: 'declare', line: line() });
    declare().fill({ reason: REASON, reference: ' REF-1 ' });
    expect(declare().blocked()).toBe(true);
    declare().fill({ day: '2026-01-05' });
    declare().submit();
    await settled();
    onClose.mockReset();
    const withdraw = dialog({ action: 'withdraw', line: line() });
    withdraw().fill({ reason: REASON });
    withdraw().submit();
    await settled();
    expect(sent()).toEqual([{ path: '/api/platform/voice/lines/declaration', action: 'declare', lineId: 'l1', declaredOn: '2026-01-05', reference: 'REF-1', reason: REASON },
      { path: '/api/platform/voice/lines/declaration', action: 'withdraw', lineId: 'l1', reason: REASON }]);
  });

  it('says every refusal in its own sentence, keeps what was typed, and can be sent again; an answer without a change says so', async () => {
    const { failed, ...known } = TEXTS.errors;
    const form = dialog({ action: 'checking', request: request({ status: 'needs_customer' }) });
    form().fill({ reason: REASON });
    const says = () => JSON.stringify(form().all.map((e) => (typeof e.props.children === 'string' ? e.props.children : '')));
    for (const [code, text] of [...Object.entries(known), ['internal', failed]]) {
      h.fetch.mockResolvedValueOnce(answer(409, { code }));
      form().submit();
      await vi.waitFor(() => expect(says()).toContain(JSON.stringify(text).slice(1, -1)));
      expect(form().blocked(), code).toBe(false);
    }
    expect(new Set(Object.values(TEXTS.errors)).size).toBe(Object.keys(TEXTS.errors).length);
    expect(onClose).not.toHaveBeenCalled();
    h.fetch.mockResolvedValueOnce(answer(200, { changed: false }));
    form().submit();
    await settled();
    expect(onClose).toHaveBeenCalledWith({ sent: true, message: TEXTS.unchanged });
  });

  it('the rent price is sent once, after a question that names the price; the price of a minute as before', async () => {
    const onTried = vi.fn();
    const form = mount(() => PriceForm({ item: 'numberPrice', onTried }));
    const type = (label: string, value: string) => (form().all.find((e) => e.props.id === `voice-number-price-${label}`)!.props.onChange as (value: string) => void)(value);
    type('amount', '6.05');
    type('reason', REASON);
    form().submit();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(form().ask).toMatchObject({ open: true, title: 'Set the rent to ₹6.05 a month?' });
    const { onConfirm } = form().ask;
    await Promise.all([onConfirm(), onConfirm()]);
    expect(sent()).toEqual([{ path: '/api/platform/voice/lines/number-price', paise: 605, validFrom: null, reason: REASON }]);
    expect(onTried.mock.calls).toEqual([[true]]);

    const minute = mount(() => PriceForm({ item: 'price', onTried }));
    const typeMinute = (label: string, value: string) => (minute().all.find((e) => e.props.id === `voice-price-${label}`)!.props.onChange as (value: string) => void)(value);
    typeMinute('amount', '6.05');
    typeMinute('reason', REASON);
    const drawn = minute();
    drawn.submit();
    drawn.submit();
    await vi.waitFor(() => expect(onTried).toHaveBeenCalledTimes(2));
    expect(sent().slice(1)).toEqual([{ path: '/api/platform/voice/price', paise: 605, validFrom: null, reason: REASON }]);
    expect(minute().all.some((e) => e.type === ConfirmDialog)).toBe(false);
  });
});
