// The tab Complaints (ca3-d1): what each role sees and may press, and the forms sent for real: one request for two clicks, a clear sentence for
// every refusal, the page loaded again after a change, and the choice of a workspace. All ids and the number are invented.
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The forms are called without a page, so React's state, refs and effects are then a list kept here between renders.
const h = vi.hoisted(() => ({ cells: null as null | unknown[], at: 0, fetch: vi.fn(), role: 'support' }));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  const cell = (first: () => unknown) => { const at = h.at++; if (!(at in h.cells!)) h.cells![at] = first(); return at; };
  const useState = (initial: unknown) => {
    if (!h.cells) return react.useState(initial);
    const cells = h.cells, at = cell(() => (typeof initial === 'function' ? initial() : initial));
    return [cells[at], (next: unknown) => { cells[at] = typeof next === 'function' ? next(cells[at]) : next; }];
  };
  const useRef = (initial: unknown) => (h.cells ? h.cells[cell(() => ({ current: initial }))] : react.useRef(initial));
  const useEffect = (run: () => void | (() => void), deps?: unknown[]) => {
    if (!h.cells) return react.useEffect(run, deps);
    const kept = h.cells[cell(() => ({}))] as { deps?: unknown[]; end?: void | (() => void) };
    if (kept.deps && deps?.every((d, i) => d === kept.deps![i])) return;
    kept.end?.();
    kept.deps = deps;
    kept.end = run();
  };
  // Only the role is read from a context here.
  const useContext = (context: Parameters<typeof react.useContext>[0]) => (h.cells ? h.role : react.useContext(context));
  return { ...react, default: { ...react, useState, useRef, useEffect, useContext }, useState, useRef, useEffect, useContext };
});
vi.mock('next-intl', async (original) => {
  const intl = await original<typeof import('next-intl')>();
  const messages = (await import('../../../../../messages/en.json')).default;
  return { ...intl, useTranslations: (namespace: string) => (h.cells
    ? intl.createTranslator({ locale: 'en', messages, namespace: namespace as 'Platform', onError: (error) => { throw error; } }) : intl.useTranslations(namespace)) };
});
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));

import en from '../../../../../messages/en.json';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-list';
import type { PlatformRole } from '@/lib/platform/permissions';
import type { PlatformVoiceComplaint, PlatformVoiceComplaints } from '@/types/platform';
import { ConsoleError, TableSkeleton } from '../../_components/console-ui';
import { PlatformRoleProvider } from '../../_components/platform-role';
import { ComplaintDialog, ComplaintFieldset, ComplaintsSection, ComplaintsView, WorkspaceField, type ComplaintAction } from './complaints-section';

const TEXTS = en.Platform.voice.complaints, PATH = '/api/platform/voice/complaints';
const ACCOUNT = '11111111-1111-4111-8111-111111111111', REASON = 'They wrote us an email', PHONE = '+919800012345';
const WORKSPACE = { accountId: ACCOUNT, accountName: 'Acme' };
const complaint = (over: Partial<PlatformVoiceComplaint> = {}): PlatformVoiceComplaint => ({ id: 'c1', ...WORKSPACE, kind: 'unwanted_call', source: 'authority', byStaff: true,
  hasCall: false, createdAt: '2026-12-20T09:00:00.000Z', closedAt: null, result: null, ...over });
const closed = complaint({ id: 'c2', closedAt: '2026-12-22T09:00:00.000Z', result: 'not_ours', byStaff: false, hasCall: true });
const list = (over: Partial<PlatformVoiceComplaints> = {}): PlatformVoiceComplaints => {
  const items = over.items ?? [complaint(), closed];
  return { linesOn: true, page: 0, pageSize: 50, total: items.length, items, ...over };
};
function view(data: PlatformVoiceComplaints, role: PlatformRole = 'support') {
  h.cells = null;
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" now={new Date('2026-12-23T10:00:00Z')} onError={(error) => { throw error; }}>
      <PlatformRoleProvider role={role}><ComplaintsView data={data} onAction={() => {}} onPage={() => {}} /></PlatformRoleProvider>
    </NextIntlClientProvider>);
}

describe('the list', () => {
  it('shows what the complaint is about, who wrote it down, its age and its result; only an open one can be closed', () => {
    const [first, second] = view(list()).split('data-testid="voice-complaint-row"').slice(1);
    for (const text of ['Acme', TEXTS.kinds.unwanted_call, TEXTS.sources.authority, TEXTS.byStaff, '3 days old', `aria-label="${TEXTS.actions.close}: Acme, ${TEXTS.kinds.unwanted_call}"`])
      expect(first).toContain(text);
    for (const text of [TEXTS.byWorkspace, TEXTS.hasCall, TEXTS.results.not_ours, 'Dec 22, 2026']) expect(second).toContain(text);
    expect(second).not.toContain('days old');
    expect(second).not.toContain(`aria-label="${TEXTS.actions.close}`);
  });

  it('says that there are none, that the switch is off, and which part of a long list is shown', () => {
    expect(view(list({ items: [] }))).toContain(TEXTS.empty);
    expect(view(list())).not.toContain('voice-complaints-off');
    expect(view(list({ linesOn: false }))).toContain(TEXTS.switchedOff);
    const second = view(list({ page: 1, total: 52 }));
    expect(second).toContain('Showing 51-52 of 52');
    expect(second).toContain(`aria-label="${TEXTS.pages.nav}"`);
  });

  it('a role without the right to write gets no button to close', () => {
    expect(view(list())).toContain(`>${TEXTS.actions.close}</button>`);
    expect(view(list(), 'billing')).not.toContain(`>${TEXTS.actions.close}</button>`);
  });
});

type Element = ReactElement<Record<string, unknown>>;
/** Every element of a rendered tree. */
function* elements(node: ReactNode): Generator<Element> {
  if (Array.isArray(node)) { for (const child of node) yield* elements(child); return; }
  if (!node || typeof node !== 'object' || !('props' in node)) return;
  yield node as Element;
  yield* elements((node as Element).props.children as ReactNode);
}
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const paths = () => h.fetch.mock.calls.map(([path]) => path);
const sent = () => h.fetch.mock.calls.map(([path, init]) => ({ path, ...JSON.parse(init.body) }));
/** Renders the component again on each call, as React would. */
function mount(component: () => ReactNode) {
  const cells: unknown[] = [];
  return () => {
    h.cells = cells;
    h.at = 0;
    const all = [...elements(component())];
    const props = (type: unknown) => all.find((e) => e.type === type)?.props as Record<string, (value?: unknown) => unknown> & Record<string, unknown>;
    return { all, props, words: JSON.stringify(all.map((e) => e.props.children).filter((text) => typeof text === 'string')),
      submit: () => props('form').onSubmit({ preventDefault() {} }), fill: (change: object) => props(ComplaintFieldset).onChange(change),
      disabled: () => all.filter((e) => e.type === Button).map((e) => e.props.disabled),
      button: (text: string) => all.find((e) => e.type === Button && e.props.children === text)?.props as { onClick: () => void } | undefined };
  };
}
const onClose = vi.fn();
const dialog = (action: ComplaintAction) => mount(() => ComplaintDialog({ action, results: { current: null }, onClose }));
const settled = () => vi.waitFor(() => expect(onClose).toHaveBeenCalled());

beforeEach(() => { h.role = 'support'; h.fetch.mockReset(); onClose.mockReset(); h.fetch.mockImplementation(async () => answer(200, { changed: true })); });

describe('the forms', () => {
  it('two clicks record one complaint, and both buttons are off while it is sent', async () => {
    const form = dialog({ action: 'record' });
    for (const change of [{ workspace: WORKSPACE }, { kind: 'privacy' }, { source: 'caller' }, { phone: ` ${PHONE} ` }]) {
      form().fill(change);
      expect(form().disabled()).toEqual([false, true]);
    }
    form().fill({ reason: ` ${REASON} ` });
    expect(form().disabled()).toEqual([false, false]);
    const drawn = form();
    drawn.submit();
    drawn.submit();
    expect(form().disabled()).toEqual([true, true]);
    await settled();
    expect(sent()).toEqual([{ path: PATH, action: 'record', accountId: ACCOUNT, kind: 'privacy', source: 'caller', phone: PHONE, reason: REASON }]);
    expect(onClose).toHaveBeenCalledWith({ sent: true, message: TEXTS.saved.recordWithNumber });
  });

  it('a complaint without a number sends null and says that nothing went on the list', async () => {
    const form = dialog({ action: 'record' });
    form().fill({ workspace: WORKSPACE, kind: 'other', source: 'operator', phone: ' ', reason: REASON });
    form().submit();
    await settled();
    expect(sent()[0].phone).toBeNull();
    expect(onClose).toHaveBeenCalledWith({ sent: true, message: TEXTS.saved.record });
  });

  it('taking a number off says that the person must have asked in writing, and tells when it was not on the list', async () => {
    const form = dialog({ action: 'allow_number' });
    expect(form().words).toContain(TEXTS.askedInWriting);
    expect(dialog({ action: 'record' })().words).not.toContain(TEXTS.askedInWriting);
    form().fill({ workspace: WORKSPACE, reason: REASON });
    expect(form().disabled()).toEqual([false, true]);
    form().fill({ phone: PHONE });
    form().submit();
    await settled();
    expect(sent()).toEqual([{ path: PATH, action: 'allow_number', accountId: ACCOUNT, phone: PHONE, reason: REASON }]);
    expect(onClose).toHaveBeenCalledWith({ sent: true, message: TEXTS.saved.allow_number });
    const again = dialog({ action: 'allow_number' });
    again().fill({ workspace: WORKSPACE, phone: PHONE, reason: REASON });
    h.fetch.mockResolvedValueOnce(answer(200, { changed: false }));
    again().submit();
    await vi.waitFor(() => expect(onClose).toHaveBeenLastCalledWith({ sent: true, message: TEXTS.saved.allow_numberUnchanged }));
  });

  it('closing needs a result and goes to the address of the complaint', async () => {
    const form = dialog({ action: 'close', complaint: complaint() });
    form().fill({ reason: REASON });
    expect(form().disabled()).toEqual([false, true]);
    form().fill({ result: 'solved' });
    form().submit();
    await settled();
    expect(sent()).toEqual([{ path: `${PATH}/c1/close`, accountId: ACCOUNT, result: 'solved', reason: REASON }]);
    expect(onClose).toHaveBeenCalledWith({ sent: true, message: TEXTS.saved.close });
  });

  it('says every refusal in its own sentence, keeps what was typed, and can be sent again', async () => {
    const { failed, failedSafe, ...known } = TEXTS.errors;
    const refuse = async (form: ReturnType<typeof dialog>, code: string, text: string) => {
      h.fetch.mockResolvedValueOnce(answer(409, { code }));
      form().submit();
      await vi.waitFor(() => expect(form().words).toContain(JSON.stringify(text)));
      expect(form().disabled(), code).toEqual([false, false]);
      expect(form().props(ComplaintFieldset).fields).toMatchObject({ reason: REASON });
    };
    const record = dialog({ action: 'record' });
    record().fill({ workspace: WORKSPACE, kind: 'other', source: 'other', reason: REASON });
    for (const [code, text] of [...Object.entries(known), ['internal', failed]]) await refuse(record, code, text);
    const close = dialog({ action: 'close', complaint: complaint() });
    close().fill({ result: 'solved', reason: REASON });
    await refuse(close, 'internal', failedSafe);
    h.fetch.mockResolvedValueOnce(answer(403, { code: 'platform_forbidden' }));
    close().submit();
    await vi.waitFor(() => expect(close().words).toContain(en.Platform.roleCannot));
    expect(new Set(Object.values(TEXTS.errors)).size).toBe(Object.keys(TEXTS.errors).length);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('asks for the number with its country code, and for a reason without one', () => {
    h.cells = null;
    const fields = { workspace: null, kind: '', source: '', phone: '', result: '', reason: '' };
    const html = renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <ComplaintFieldset action={{ action: 'record' }} fields={fields} onChange={() => {}} /></NextIntlClientProvider>);
    for (const id of ['workspace', 'kind', 'source', 'phone', 'reason']) expect(html).toMatch(new RegExp(`<label[^>]* for="voice-complaint-${id}"`));
    expect(html).toMatch(new RegExp(`id="voice-complaint-reason-hint"[^>]*>${TEXTS.fields.reasonHint} `));
    expect(html).toContain(TEXTS.fields.phoneHint);
  });
});

it('a workspace is searched with Enter without sending the form, then chosen; a new search forgets the choice', async () => {
  const onChange = vi.fn(), preventDefault = vi.fn();
  const field = mount(() => WorkspaceField({ value: null, onChange }));
  const input = () => field().all.find((e) => e.props.id === 'voice-complaint-workspace')!.props as Record<string, (event: unknown) => void>;
  h.fetch.mockImplementation(async () => answer(200, { tenants: [{ accountId: ACCOUNT, name: 'Acme', ownerEmail: 'owner@example.test', slug: 'acme' }], nextCursor: null }));
  input().onChange({ target: { value: ' Ac&me ' } });
  input().onKeyDown({ key: 'Enter', preventDefault });
  expect(preventDefault).toHaveBeenCalled();
  expect(onChange).toHaveBeenCalledWith(null);
  await vi.waitFor(() => expect(field().words).toContain('1 workspace found'));
  expect(paths()).toEqual(['/api/platform/tenants?search=Ac%26me&limit=10']);
  field().props(ChoiceRow).onChoose();
  expect(onChange).toHaveBeenLastCalledWith(WORKSPACE);
  for (const [reply, text] of [[answer(200, { tenants: [], nextCursor: null }), TEXTS.workspace.none], [answer(500, {}), TEXTS.workspace.failed]] as const) {
    h.fetch.mockResolvedValueOnce(reply);
    field().button(TEXTS.workspace.search)!.onClick();
    await vi.waitFor(() => expect(field().words).toContain(text));
    expect(field().props(ChoiceRow)).toBeUndefined();
  }
});

describe('the tab', () => {
  const tab = () => mount(() => ComplaintsSection());

  it('loads, says when it cannot, and tries again', async () => {
    h.fetch.mockImplementation(async () => answer(500, {}));
    const page = tab();
    expect(page().props(TableSkeleton)).toBeDefined();
    await vi.waitFor(() => expect(page().props(ConsoleError)?.message).toBe(TEXTS.loadFailed));
    h.fetch.mockImplementation(async () => answer(200, list()));
    page().props(ConsoleError).onRetry();
    await vi.waitFor(() => expect(page().props(ComplaintsView)?.data).toEqual(list()));
  });

  it('turns the page, and loads that page again after a change with its result on the screen', async () => {
    h.fetch.mockImplementation(async () => answer(200, list({ total: 60 })));
    const page = tab();
    await vi.waitFor(() => expect(page().props(ComplaintsView)).toBeDefined());
    page().props(ComplaintsView).onPage(1);
    await vi.waitFor(() => expect(page().props(ComplaintsView)).toBeDefined());
    page().props(ComplaintsView).onAction({ action: 'close', complaint: complaint() });
    page().props(ComplaintDialog).onClose({ sent: true, message: TEXTS.saved.close });
    expect(page().props(ComplaintDialog)).toBeUndefined();
    expect(page().words).toContain(TEXTS.saved.close);
    expect(paths()).toEqual([`${PATH}?page=0`, `${PATH}?page=1`, `${PATH}?page=1`]);
    page().button(TEXTS.actions.record)!.onClick();
    page().props(ComplaintDialog).onClose({ sent: false });
    page();
    expect(h.fetch).toHaveBeenCalledTimes(3);
  });

  it('only a role that may write gets the two forms', () => {
    const { record, allow_number } = TEXTS.actions;
    const shown = (role: PlatformRole) => { h.role = role; const page = tab()(); return [record, allow_number].map((text) => !!page.button(text)); };
    expect(shown('support')).toEqual([true, true]);
    expect(shown('billing')).toEqual([false, false]);
  });
});
