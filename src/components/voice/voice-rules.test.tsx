// ca3-d1: the calling terms, the do-not-call list, complaints, and both on the page of a call. There is no DOM here: a component is rendered with its
// own small state, and its real handlers are used, as in line-onboarding.test.tsx. The screens themselves: e2e/voice-rules.spec.ts.
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  on: false, cells: [] as unknown[], at: 0, fetch: vi.fn(), success: vi.fn(), role: 'owner', confirm: true, asked: null as { body?: unknown } | null, focused: [] as string[],
}));
vi.mock('react', async (original) => {
  const real = await original<typeof import('react')>();
  const cell = (first: unknown) => { const at = h.at++; if (!(at in h.cells)) h.cells[at] = first; return at; };
  return {
    ...real,
    useState: (initial: unknown) => {
      if (!h.on) return real.useState(initial);
      const at = cell(initial), cells = h.cells;
      return [cells[at], (next: unknown) => { cells[at] = typeof next === 'function' ? (next as (old: unknown) => unknown)(cells[at]) : next; }];
    },
    useRef: (initial: unknown) => (h.on ? h.cells[cell({ current: initial })] : real.useRef(initial)),
    useCallback: (fn: () => unknown, deps: unknown[]) => (h.on ? h.cells[cell(fn)] : real.useCallback(fn, deps)),
    useEffect: (run: () => unknown, deps: unknown[]) => {
      if (!h.on) return;
      const at = cell(null), before = h.cells[at] as unknown[] | null;
      if (before && deps.every((dep, i) => Object.is(dep, before[i]))) return;
      h.cells[at] = deps;
      run();
    },
  };
});
vi.mock('next-intl', async (original) => {
  const real = await original<typeof import('next-intl')>();
  const { default: messages } = await import('../../../messages/en.json');
  return { ...real, useLocale: () => (h.on ? 'en' : real.useLocale()), useTranslations: (namespace: never) => (h.on ? real.createTranslator({ locale: 'en', messages, namespace }) : real.useTranslations(namespace)) };
});
vi.mock('sonner', () => ({ toast: { success: h.success, error: vi.fn() } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('@/hooks/use-can', () => ({
  useCan: (action: string, area?: string) => (action === 'transfer-ownership' ? h.role === 'owner' : action === 'send-messages' && area === 'calls' && h.role !== 'viewer'),
}));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async (options: { body?: unknown }) => { h.asked = options; return h.confirm; } }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatDate: (value: string) => value.slice(0, 10) }) }));

import en from '../../../messages/en.json';
import type { ComplaintView } from '@/lib/voice/complaints';
import type { DncEntryView } from '@/lib/voice/dnc-list';
import type { VoiceLinesPage } from '@/lib/voice/settings';
import { CheckForm, CheckRow, Sheet } from './call-checks';
import type { CheckCall, CheckInput } from '@/lib/voice/checks';
import { VoiceLines } from './voice-lines';
import { CallingTerms, CallRules, ComplaintForm, Complaints, DncList } from './voice-rules';

const texts = en.Voice.rules, general = en.Voice.lines.problems;
type Props = Record<string, unknown> & { children?: ReactNode };
type Found = { type: unknown; props: Props };
/** A component with its own state, its lists drawn row by row. `one` finds by a property, `button` by its words, `text` is all that is said. */
function mount<P>(component: (props: P) => ReactNode, props: P) {
  const cells: unknown[] = [];
  let said: string[] = [];
  const all = (): Found[] => {
    Object.assign(h, { on: true, cells, at: 0 });
    const found: Found[] = [];
    said = [];
    const walk = (node: ReactNode): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (typeof node === 'string') said.push(node);
      if (!node || typeof node !== 'object' || !('props' in node)) return;
      const element = node as ReactElement<Props>;
      found.push(element);
      const { children, list } = element.props as { children?: unknown; list?: { items?: unknown[] } | null };
      if (typeof children === 'function') return list?.items?.forEach((item) => walk(children(item)));
      walk(children as ReactNode);
    };
    try { walk(component(props)); } finally { h.on = false; }
    return found;
  };
  const one = (key: string, value?: unknown) => all().find((e) => key in e.props && (value === undefined || e.props[key] === value))?.props;
  const button = (words: string) => all().find((e) => [e.props.children].flat().includes(words) && 'className' in e.props && 'type' in e.props)?.props;
  const text = () => { all(); return said.join(' '); };
  return { all, one, button, text };
}
const call = (props: Props | undefined, name: string, value?: unknown) => (props![name] as (value?: unknown) => void)(value);
const submit = (props: Props | undefined) => call(props, 'onSubmit', { preventDefault: () => {} });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const answer = (status: number, body: unknown = {}) => h.fetch.mockResolvedValueOnce(Response.json(body, { status }));
const refuse = (status: number, code?: string) => answer(status, { error: code ?? 'x', code });
const sent = (n: number) => { const [url, init] = h.fetch.mock.calls[n]; return [init.method ?? 'GET', url, init.body && JSON.parse(init.body)]; };
const listOf = <T,>(items: T[], over: object = {}) => ({ items, total: items.length, page: 0, page_size: 25, ...over });
async function shown<P>(component: (props: P) => ReactNode, props: P) {
  const it = mount(component, props);
  it.all();
  await settle();
  return it;
}

const ENTRY: DncEntryView = { id: 'd1', phone_number: '919876543210', source: 'voice', call_id: 'c1', created_at: '2027-01-02T10:00:00.000Z' };
const COMPLAINT: ComplaintView = { id: 'k1', kind: 'unwanted_call', source: 'caller', by_staff: false, call_id: 'c1', created_at: '2027-01-02T10:00:00.000Z', closed_at: null, result: null };

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(h, { role: 'owner', confirm: true, focused: [] });
  vi.stubGlobal('document', { getElementById: (id: string) => ({ focus: () => { h.focused.push(id); } }) });
});

describe('the switch', () => {
  const page = { lines: [], agents: [] } as unknown as VoiceLinesPage;
  it.each([['off', page, false], ['on', { ...page, request: null }, true]])('%s: the rules stand there or not', async (_, body, there) => {
    answer(200, body);
    const it = await shown(VoiceLines, { children: 'the rules' });
    expect(it.text().includes('the rules')).toBe(there);
  });
});

describe('the calling terms', () => {
  const terms = (version: string | null, accepted_at: string | null = null) => ({ terms: { version, accepted_at } });
  it('says nothing without a text, and has a retry when it cannot be loaded', async () => {
    answer(200, terms(null));
    expect((await shown(CallingTerms, {})).all()).toEqual([]);
    answer(500);
    const it = await shown(CallingTerms, {});
    answer(200, terms('v1'));
    call(it.one('problem', 'failed'), 'onRetry');
    await settle();
    expect(it.text()).toContain('Version v1 is not accepted yet.');
  });
  it('the owner accepts the version shown, once', async () => {
    answer(200, terms('v1'));
    const it = await shown(CallingTerms, {});
    expect(it.one('href', '/calling-terms')).toMatchObject({ target: '_blank' });
    answer(200, terms('v1', '2027-01-03T10:00:00.000Z'));
    const button = it.button(texts.terms.accept);
    call(button, 'onClick');
    call(button, 'onClick');
    await settle();
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(sent(1)).toEqual(['POST', '/api/voice/terms', { version: 'v1' }]);
    expect(it.text()).toContain('Version v1 was accepted on 2027-01-03.');
    expect(it.button(texts.terms.accept)).toBeUndefined();
  });
  it('a new version is loaded and said, and not accepted by itself', async () => {
    answer(200, terms('v1'));
    const it = await shown(CallingTerms, {});
    refuse(409, 'terms_changed');
    answer(200, terms('v2'));
    call(it.button(texts.terms.accept), 'onClick');
    await settle();
    expect(it.text()).toContain(texts.terms.changed);
    expect(it.text()).toContain('Version v2 is not accepted yet.');
    expect(h.fetch).toHaveBeenCalledTimes(3);
  });
  it('a lost answer is no error when the terms read again are accepted', async () => {
    answer(200, terms('v1'));
    const it = await shown(CallingTerms, {});
    h.fetch.mockRejectedValueOnce(new Error('offline'));
    answer(200, terms('v1', '2027-01-03T10:00:00.000Z'));
    call(it.button(texts.terms.accept), 'onClick');
    await settle();
    expect(it.text()).toContain('Version v1 was accepted');
    expect(it.one('data-rules-error')).toBeUndefined();
    expect(h.success).toHaveBeenCalledWith(texts.terms.done);
  });
  it('an admin reads that the owner must accept, and gets no button', async () => {
    h.role = 'admin';
    answer(200, terms('v1'));
    const it = await shown(CallingTerms, {});
    expect(it.text()).toContain(texts.terms.ownerOnly);
    expect(it.button(texts.terms.accept)).toBeUndefined();
  });
});

describe('the do-not-call list', () => {
  const list = async (items: DncEntryView[], over = {}) => { answer(200, listOf(items, over)); return shown(DncList, {}); };
  it('says how each number came there, links its call, and has no button for one from a complaint', async () => {
    const it = await list([ENTRY, { ...ENTRY, id: 'd2', source: 'key' }, { ...ENTRY, id: 'd3', source: 'staff', call_id: null }, { ...ENTRY, id: 'd4', source: 'complaint', phone_number: '+91 98•••210' }]);
    const text = it.text();
    for (const words of ['+919876543210', '+91 98•••210', 'asked for it in a call, 2027-01-02', 'pressed 9', 'by a member', 'by our support team after a complaint', texts.dnc.fromComplaint]) expect(text).toContain(words);
    expect(it.all().filter((e) => [e.props.children].flat().includes(texts.dnc.remove))).toHaveLength(3);
    expect(it.all().filter((e) => e.props.id === 'c1')).toHaveLength(3);
  });
  it('is empty, or failed with a retry, in words', async () => {
    expect((await list([])).one('empty')!.empty).toBe(texts.dnc.empty);
    answer(500);
    expect((await shown(DncList, {})).one('list')!.list).toBe('failed');
  });
  it('adds a typed number once and reads the list again', async () => {
    const it = await list([]);
    call(it.one('id', 'voice-dnc-phone'), 'onChange', { target: { value: ' +91 98765 43210 ' } });
    answer(200, { do_not_call: 'listed' });
    answer(200, listOf([ENTRY]));
    const form = it.one('onSubmit');
    submit(form);
    submit(form);
    await settle();
    expect(h.fetch).toHaveBeenCalledTimes(3);
    expect(sent(1)).toEqual(['POST', '/api/voice/dnc', { phone: '+91 98765 43210' }]);
    expect(it.one('id', 'voice-dnc-phone')!.value).toBe('');
    expect(it.text()).toContain('+919876543210');
  });
  it.each([
    [400, 'invalid_phone', texts.dnc.errors.invalid_phone], [429, undefined, general.slow_down], [403, undefined, general.forbidden], [500, undefined, general.failed],
  ])('%s %s stands at the field, which keeps the number', async (status, code, sentence) => {
    const it = await list([]);
    call(it.one('id', 'voice-dnc-phone'), 'onChange', { target: { value: '98765' } });
    refuse(status, code);
    submit(it.one('onSubmit'));
    await settle();
    expect(it.text()).toContain(sentence);
    expect(it.one('id', 'voice-dnc-phone')).toMatchObject({ value: '98765', 'aria-invalid': true, 'aria-describedby': expect.stringContaining('voice-dnc-error') });
    expect(h.focused).toEqual(['voice-dnc-phone']);
  });
  it('an older page that comes late does not replace a newer one', async () => {
    const it = await list([ENTRY], { total: 60 });
    const late: ((response: Response) => void)[] = [];
    h.fetch.mockImplementation(() => new Promise((resolve) => { late.push(resolve); }));
    const onPage = it.one('onPage')!.onPage as (page: number) => void;
    onPage(1);
    onPage(2);
    late[1](Response.json(listOf([{ ...ENTRY, phone_number: '919876543222' }], { page: 2, total: 60 })));
    await settle();
    late[0](Response.json(listOf([{ ...ENTRY, phone_number: '919876543211' }], { page: 1, total: 60 })));
    await settle();
    expect(it.text()).toContain('+919876543222');
    expect(it.text()).not.toContain('+919876543211');
  });
  it('an empty field sends nothing', async () => {
    const it = await list([]);
    submit(it.one('onSubmit'));
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(it.text()).toContain(texts.dnc.errors.invalid_phone);
  });
  it('takes a number off only after the question, and goes back a page when the last row went', async () => {
    const it = await list([ENTRY], { page: 1, total: 26 });
    h.confirm = false;
    call(it.button(texts.dnc.remove), 'onClick');
    await settle();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(renderToStaticMarkup(<>{h.asked!.body as ReactNode}</>)).toMatch(/<bdi dir="ltr"[^>]*>\+919876543210<\/bdi>/);
    h.confirm = true;
    answer(200, { ok: true });
    answer(200, listOf([], { page: 1, total: 25 }));
    answer(200, listOf([ENTRY], { total: 25 }));
    call(it.button(texts.dnc.remove), 'onClick');
    await settle();
    expect([1, 2, 3].map(sent)).toEqual([['DELETE', '/api/voice/dnc/d1', { asked_again: true }], ['GET', '/api/voice/dnc?page=1', undefined], ['GET', '/api/voice/dnc?page=0', undefined]]);
  });
  it.each([[409, 'from_complaint', texts.dnc.errors.from_complaint], [404, 'not_found', texts.dnc.errors.not_found]])('%s %s is said, and the list is read again', async (status, code, sentence) => {
    const it = await list([ENTRY]);
    refuse(status, code);
    answer(200, listOf([]));
    call(it.button(texts.dnc.remove), 'onClick');
    await settle();
    expect(it.text()).toContain(sentence);
    expect(h.fetch).toHaveBeenCalledTimes(3);
  });
});

describe('complaints', () => {
  const list = async (items: ComplaintView[]) => { answer(200, listOf(items)); return shown(Complaints, {}); };
  it('a closed one says how it ended, and one of our staff has no button', async () => {
    const closed = await list([{ ...COMPLAINT, closed_at: '2027-01-05T10:00:00.000Z', result: 'not_ours' }]);
    expect(closed.text()).toContain('Not about our calls, closed on 2027-01-05');
    expect(closed.button(texts.complaints.close)).toBeUndefined();
    const staff = await list([{ ...COMPLAINT, by_staff: true }]);
    expect(staff.text()).toContain(texts.complaints.byStaff);
    expect(staff.button(texts.complaints.close)).toBeUndefined();
  });
  it.each([[200, undefined, ''], [409, 'complaint_closed', texts.complaints.errors.complaint_closed], [409, 'complaint_by_staff', texts.complaints.errors.complaint_by_staff], [404, 'not_found', general.not_found]])(
    'closing needs a result; after %s %s the list is read again', async (status, code, sentence) => {
      const it = await list([COMPLAINT]);
      call(it.button(texts.complaints.close), 'onClick');
      expect(it.button(texts.complaints.close)!.disabled).toBe(true);
      call(it.one('id', 'voice-complaint-result'), 'onChange', 'solved');
      if (code) refuse(status, code); else answer(status, { complaint: COMPLAINT });
      answer(200, listOf([]));
      submit(it.one('onSubmit'));
      await settle();
      expect([1, 2].map(sent)).toEqual([['PATCH', '/api/voice/complaints/k1', { result: 'solved' }], ['GET', '/api/voice/complaints?page=0', undefined]]);
      expect(it.text()).toContain(sentence);
    });
  it.each([['solved', false], ['not_true', true]] as const)('a lost answer is an error only when the list does not show it closed as asked: %s', async (result, failed) => {
    const it = await list([COMPLAINT]);
    call(it.button(texts.complaints.close), 'onClick');
    call(it.one('id', 'voice-complaint-result'), 'onChange', 'solved');
    h.fetch.mockRejectedValueOnce(new Error('offline'));
    answer(200, listOf([{ ...COMPLAINT, closed_at: '2027-01-05T10:00:00.000Z', result }]));
    submit(it.one('onSubmit'));
    await settle();
    expect(it.text().includes(general.failed)).toBe(failed);
  });
  it('without a clear answer it is not sure, the list is read again, and again when the form is cancelled', async () => {
    const it = await list([]);
    call(it.button(texts.complaints.record), 'onClick');
    const form = mount(ComplaintForm, it.one('onUnsure') as unknown as Parameters<typeof ComplaintForm>[0]);
    call(form.one('id', 'voice-complaint-kind'), 'onChange', 'other');
    h.fetch.mockRejectedValueOnce(new Error('offline'));
    answer(200, listOf([COMPLAINT]));
    submit(form.one('onSubmit'));
    await settle();
    expect(form.text()).toContain(texts.complaints.errors.failed);
    expect(form.text()).not.toContain(general.failed);
    expect(h.focused.at(-1)).toBe('voice-complaint-save');
    expect(sent(2)).toEqual(['GET', '/api/voice/complaints?page=0', undefined]);
    expect(it.text()).toContain(texts.complaints.kinds.unwanted_call);
    answer(200, listOf([COMPLAINT]));
    call(form.button(texts.complaints.cancel), 'onClick');
    await settle();
    expect(sent(3)).toEqual(['GET', '/api/voice/complaints?page=0', undefined]);
  });
  it('a clear refusal keeps its own sentence and takes the focus back', async () => {
    const onUnsure = vi.fn(), it = mount(ComplaintForm, { callId: 'c1', onDone: vi.fn(), onUnsure, onClose: vi.fn() });
    call(it.one('id', 'voice-complaint-kind'), 'onChange', 'other');
    refuse(404, 'not_found');
    submit(it.one('onSubmit'));
    await settle();
    expect(it.text()).toContain(general.not_found);
    expect(h.focused.at(-1)).toBe('voice-complaint-save');
    expect(onUnsure).not.toHaveBeenCalled();
  });
  it('needs a kind, and two clicks write one down', async () => {
    const onDone = vi.fn(), it = mount(ComplaintForm, { callId: 'c1', lists: true, onDone, onClose: vi.fn() });
    submit(it.one('onSubmit'));
    expect(it.one('id', 'voice-complaint-kind')!.error).toBe(texts.complaints.kindRequired);
    expect(h.fetch).not.toHaveBeenCalled();
    call(it.one('id', 'voice-complaint-kind'), 'onChange', 'unwanted_call');
    expect(it.one('id', 'voice-complaint-kind')).toMatchObject({ error: null, hint: texts.complaints.alsoListed });
    answer(201, { complaint: COMPLAINT, do_not_call: 'no_number' });
    const form = it.one('onSubmit');
    submit(form);
    submit(form);
    await settle();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(sent(0)).toEqual(['POST', '/api/voice/complaints', { kind: 'unwanted_call', source: 'caller', call_id: 'c1' }]);
    expect(onDone).toHaveBeenCalledExactlyOnceWith('no_number');
  });
});

describe('on the page of a call', () => {
  const rules = (over: Partial<Parameters<typeof CallRules>[0]['call']> = {}, onChanged = vi.fn()) => mount(CallRules, { call: { id: 'c1', do_not_call: false, can_complain: true, ...over }, onChanged });
  const buttons = (it: ReturnType<typeof rules>) => [texts.call.add, texts.complaints.record].map((words) => !!it.button(words));
  it('shows nothing without a number or with the switch off, and to each role what it may do', () => {
    expect(rules({ do_not_call: null, can_complain: false }).all()).toEqual([]);
    // An older app during a deployment sends neither field.
    expect(rules({ do_not_call: undefined, can_complain: undefined }).all()).toEqual([]);
    expect(buttons(rules())).toEqual([true, true]);
    h.role = 'agent';
    expect(buttons(rules({ can_complain: false }))).toEqual([true, false]);
    expect(buttons(rules({ do_not_call: true, can_complain: false }))).toEqual([false, false]);
    expect(rules({ do_not_call: true, can_complain: false }).text()).toContain(texts.call.listed);
    h.role = 'viewer';
    expect(buttons(rules({ can_complain: false }))).toEqual([false, false]);
  });
  it('a call without a number offers a complaint only, and says that no number goes on the list', () => {
    const it = rules({ do_not_call: null });
    expect(buttons(it)).toEqual([false, true]);
    expect(it.text()).not.toContain(texts.call.hint);
    call(it.button(texts.complaints.record), 'onClick');
    const form = mount(ComplaintForm, it.one('callId', 'c1') as unknown as Parameters<typeof ComplaintForm>[0]);
    call(form.one('id', 'voice-complaint-kind'), 'onChange', 'unwanted_call');
    expect(form.one('id', 'voice-complaint-kind')!.hint).toBe(texts.complaints.notListed);
  });
  it.each([['listed', false], ['listed_contact', true]])('%s is marked, and the number of a contact is explained', async (do_not_call, explained) => {
    const onChanged = vi.fn(), it = rules({}, onChanged);
    answer(200, { do_not_call });
    const button = it.button(texts.call.add);
    call(button, 'onClick');
    call(button, 'onClick');
    await settle();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(sent(0)).toEqual(['POST', '/api/voice/dnc', { call_id: 'c1' }]);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(it.text()).toContain(texts.call.listed);
    expect(it.text().includes(texts.call.listedContact)).toBe(explained);
    expect(buttons(it)).toEqual([false, true]);
  });
  it.each([[409, 'no_number', texts.call.errors.no_number], [409, 'list_busy', texts.call.errors.list_busy], [404, 'not_found', general.not_found], [500, undefined, general.failed]])(
    '%s %s has its own sentence and marks nothing', async (status, code, sentence) => {
      const it = rules();
      refuse(status, code);
      call(it.button(texts.call.add), 'onClick');
      await settle();
      expect(it.text()).toContain(sentence);
      expect(it.text()).not.toContain(texts.call.listed);
      expect(h.focused).toEqual(['voice-call-rules-add']);
    });
  it('once the call is read again it says itself whether the number is listed', async () => {
    const props = { call: { id: 'c1', do_not_call: false as boolean | null, can_complain: true }, onChanged: vi.fn() }, it = mount(CallRules, props);
    answer(200, { do_not_call: 'listed_contact' });
    call(it.button(texts.call.add), 'onClick');
    await settle();
    props.call = { ...props.call, do_not_call: true };
    expect(it.text()).toContain(texts.call.listedContact);
    // Taken off by an admin since.
    props.call = { ...props.call, do_not_call: false };
    expect(it.text()).not.toContain(texts.call.listed);
    expect(it.text()).not.toContain(texts.call.listedContact);
    expect(it.button(texts.call.add)).toBeDefined();
  });
  it('a complaint whose number the server could not list says so, also after the call was read again', async () => {
    const props = { call: { id: 'c1', do_not_call: false as boolean | null, can_complain: true }, onChanged: vi.fn() }, it = mount(CallRules, props);
    call(it.button(texts.complaints.record), 'onClick');
    const form = mount(ComplaintForm, it.one('callId', 'c1') as unknown as Parameters<typeof ComplaintForm>[0]);
    call(form.one('id', 'voice-complaint-kind'), 'onChange', 'unwanted_call');
    answer(201, { complaint: COMPLAINT, do_not_call: 'no_number' });
    submit(form.one('onSubmit'));
    await settle();
    expect(props.onChanged).toHaveBeenCalledTimes(1);
    for (const do_not_call of [false, null]) {
      if (do_not_call === null) props.call = { ...props.call, do_not_call };
      expect(it.text()).toContain(texts.call.errors.no_number);
      expect(it.text()).not.toContain(texts.call.listed);
      expect(it.button(texts.call.add)).toBeUndefined();
    }
  });
});

describe('the weekly check sheet (ca3-f)', () => {
  const words = en.Voice.checks, INPUT: CheckInput = { opening_ok: true, task: 'done', asked: 4, captured: 3, written: 2, written_right: 1, opt_out: 'none' };
  const CHECK = { ...INPUT, checked_at: '2027-01-12T10:00:00.000Z' };
  const row = (id: string, over: Partial<CheckCall> = {}): CheckCall => ({ id, direction: 'inbound', started_at: '2027-01-05T10:00:00.000Z', duration_seconds: 65, agent: 'Asha',
    words_until: '2027-04-05T10:00:00.000Z', words_gone: false, check: null, ...over });
  const sheetOf = (calls: CheckCall[], week = '2027-01-04') => ({ week, retention_days: 90, calls });
  type FormProps = Parameters<typeof CheckForm>[0];
  const formOf = (over: Partial<FormProps> = {}) => {
    const props: FormProps = { call: row('c1'), label: 'x', onSaved: vi.fn(), onAgain: vi.fn(async () => null), onClose: vi.fn(), ...over };
    return { props, form: mount(CheckForm, props) };
  };
  const type = (form: ReturnType<typeof formOf>['form'], field: string, value: string) => call(form.one('id', `check-c1-${field}`), 'onChange', { target: { value } });
  const fill = (form: ReturnType<typeof formOf>['form']) => {
    call(form.one('id', 'check-c1-opening'), 'onChange', 'yes');
    call(form.one('id', 'check-c1-task'), 'onChange', 'done');
    for (const [field, value] of [['asked', '4'], ['captured', '3'], ['written', '2'], ['written_right', '1']]) type(form, field, value);
    call(form.one('id', 'check-c1-opt_out'), 'onChange', 'none');
  };
  const save = async (form: ReturnType<typeof formOf>['form']) => { submit(form.one('onSubmit')); await settle(); await settle(); };

  it('chooses nothing beforehand, and names every answer that is missing or wrong before it sends anything', async () => {
    const { form } = formOf();
    await save(form);
    expect(h.fetch).not.toHaveBeenCalled();
    for (const field of ['opening', 'task', 'opt_out']) expect(form.one('id', `check-c1-${field}`)).toMatchObject({ value: null, error: words.errors.choose });
    expect(form.all().filter((e) => e.props['aria-invalid']).map((e) => e.props.id)).toEqual(['check-c1-asked', 'check-c1-captured', 'check-c1-written', 'check-c1-written_right']);
    form.all();
    expect(h.focused).toEqual(['check-c1-opening']);
    fill(form);
    for (const [field, value, error] of [['asked', '21', 'from 0 to 20'], ['written', '1.5', 'from 0 to 20'], ['captured', '5', words.errors.more], ['written_right', '3', words.errors.more]]) {
      type(form, field, value);
      await save(form);
      expect(form.text()).toContain(error);
      expect(form.one('id', `check-c1-${field}-error`)).toBeDefined();
      fill(form);
    }
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it('sends the whole check once, and hands over what was saved', async () => {
    const { form, props } = formOf();
    fill(form);
    answer(200, { check: CHECK });
    const box = form.one('onSubmit');
    submit(box); submit(box);
    await settle();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(sent(0)).toEqual(['PUT', '/api/voice/checks/c1', INPUT]);
    expect(props.onSaved).toHaveBeenCalledWith(CHECK);
    expect(h.success).toHaveBeenCalledWith(words.saved);
  });
  it('a correction starts from what was saved', () => {
    const { form } = formOf({ call: row('c1', { check: { ...CHECK, opening_ok: false } }) });
    expect(['opening', 'task', 'asked', 'captured', 'written', 'written_right', 'opt_out'].map((field) => form.one('id', `check-c1-${field}`)!.value)).toEqual(['no', 'done', '4', '3', '2', '1', 'none']);
  });
  it('a lost answer: saved when the sheet says so, else an error, and what was filled in stays', async () => {
    const lost = formOf({ onAgain: async () => row('c1', { check: CHECK }) });
    fill(lost.form);
    h.fetch.mockRejectedValueOnce(new Error('offline'));
    await save(lost.form);
    expect(lost.props.onSaved).toHaveBeenCalledWith(CHECK);
    expect(lost.form.text()).not.toContain(general.failed);
    // Somebody else's check, none, or the sheet could not be read either.
    for (const now of [row('c1', { check: { ...CHECK, captured: 2 } }), row('c1'), null]) {
      const { form, props } = formOf({ onAgain: async () => now });
      fill(form);
      h.fetch.mockRejectedValueOnce(new Error('offline'));
      await save(form);
      expect(form.text()).toContain(general.failed);
      expect(form.one('id', 'check-c1-asked')!.value).toBe('4');
      expect(props.onSaved).not.toHaveBeenCalled();
    }
    const often = formOf();
    fill(often.form);
    refuse(429);
    await save(often.form);
    expect(often.form.text()).toContain(general.slow_down);
  });

  const rowOf = (it: { all: () => Found[] }, id: string) => it.all().find((e) => e.type === CheckRow && (e.props.call as CheckCall).id === id)!.props as unknown as Parameters<typeof CheckRow>[0];
  it('counts what is checked, and a save counts at once', async () => {
    answer(200, sheetOf([row('c1'), row('c2', { check: CHECK }), row('c3')]));
    const it = await shown(Sheet, undefined as never);
    expect(it.text()).toContain('1 of 3 checked');
    expect(it.text()).toMatch(/Calls from Jan 4(, 2027)? to Jan 10(, 2027)?, India time/);
    expect(it.text()).toContain('90 days');
    rowOf(it, 'c1').onSaved(CHECK);
    expect(it.text()).toContain('2 of 3 checked');
    expect(rowOf(it, 'c1').call.check).toEqual(CHECK);
  });
  it('a call that left the sheet is named, and a new week does not take the open one away', async () => {
    answer(200, sheetOf([row('c1'), row('c2')]));
    const it = await shown(Sheet, undefined as never);
    answer(200, sheetOf([row('c9')], '2027-01-11'));
    expect(await rowOf(it, 'c1').onAgain()).toBeNull();
    expect(rowOf(it, 'c1').call.id).toBe('c1');
    answer(200, sheetOf([row('c2'), row('c3')]));
    expect(await rowOf(it, 'c1').onAgain()).toBe('gone');
    expect(it.text()).toContain(words.gone);
    expect(it.all().filter((e) => e.type === CheckRow)).toHaveLength(2);
    expect(rowOf(it, 'c3')).toBeDefined();
    // Said until the next save.
    rowOf(it, 'c2').onSaved(CHECK);
    expect(it.text()).not.toContain(words.gone);
  });
  it.each([['still there', [row('c1'), row('c2')], 2], ['gone', [row('c2'), row('c3')], 1]] as const)('a look that began before another save does not undo it, the call being %s', async (_, calls, left) => {
    answer(200, sheetOf([row('c1'), row('c2')]));
    const it = await shown(Sheet, undefined as never);
    let reply: (response: Response) => void = () => {};
    h.fetch.mockReturnValueOnce(new Promise<Response>((resolve) => { reply = resolve; }));
    const looking = rowOf(it, 'c1').onAgain();
    rowOf(it, 'c2').onSaved(CHECK);
    reply(Response.json(sheetOf([...calls])));
    const found = await looking;
    expect(it.text()).toContain(`1 of ${left} checked`);
    expect(rowOf(it, 'c2').call.check).toEqual(CHECK);
    expect(found === 'gone').toBe(left === 1);
    expect(it.all().some((e) => e.type === CheckRow && (e.props.call as CheckCall).id === 'c1')).toBe(left === 2);
  });
  it.each([[403, words.forbidden], [500, words.failed], [200, words.nothing]])('an answer %s without calls says why', async (status, text) => {
    answer(status, status === 200 ? sheetOf([]) : {});
    const it = await shown(Sheet, undefined as never);
    expect(it.all().some((e) => e.props.title === text || e.props.message === text)).toBe(true);
  });
  it('a row has a link to its call, says when the words go, and every text is in the catalogue', () => {
    const html = (call: CheckCall, form = false) => renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={(error) => { throw error; }}>
        {form ? <CheckForm {...formOf({ call }).props} /> : <CheckRow {...formOf({ call }).props} />}
      </NextIntlClientProvider>);
    const open = html(row('c1')), checked = html(row('c1', { check: CHECK, words_gone: true }));
    expect(open).toContain('href="/inbox/calls/ai/c1"');
    expect(open).toContain('Words and recording are deleted after 2027-04-05');
    expect(checked).toContain(words.wordsGone);
    expect(checked).toContain(`>${words.correct}<`);
    const form = html(row('c1'), true);
    for (const question of Object.values(words.questions)) expect(form).toContain(question);
  });
});

it('every text of the call page is in the catalogue', () => {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={(error) => { throw error; }}>
      <CallRules call={{ id: 'c1', do_not_call: false, can_complain: true }} onChanged={() => {}} /><ComplaintForm callId={null} onDone={() => {}} onClose={() => {}} /><DncList />
    </NextIntlClientProvider>);
  expect(html).toContain('<bdi dir="ltr" class="whitespace-nowrap">+91 98765 43210</bdi>');
  expect(html).toContain(texts.loading);
});
