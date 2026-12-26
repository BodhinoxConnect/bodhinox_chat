// ca3-b: asking for a phone number, how the request stands, what callers hear, the rent and giving a number back. There is no DOM here: a
// component is rendered with its own small state, and its real handlers are used. The screen itself: e2e/voice-lines.spec.ts.
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  on: false, cells: [] as unknown[], at: 0, fetch: vi.fn(), success: vi.fn(), error: vi.fn(), owner: true, billing: true, confirm: true, focused: [] as string[],
  drafts: {} as Record<string, { dirty: boolean; save: () => Promise<void>; discard: () => void }>,
}));
vi.mock('react', async (original) => {
  const real = await original<typeof import('react')>();
  const cell = (first: unknown) => { const at = h.at++; if (!(at in h.cells)) h.cells[at] = first; return at; };
  return {
    ...real,
    useState: (initial: unknown) => {
      if (!h.on) return real.useState(initial);
      const at = cell(initial);
      return [h.cells[at], (next: unknown) => { h.cells[at] = typeof next === 'function' ? (next as (old: unknown) => unknown)(h.cells[at]) : next; }];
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
  // Outside a provider (the handlers are called without one) the texts are the same.
  return { ...real, useTranslations: (namespace: never) => (h.on ? real.createTranslator({ locale: 'en', messages, namespace }) : real.useTranslations(namespace)) };
});
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('@/hooks/use-can', () => ({ useCan: (action: string, area?: string) => (action === 'transfer-ownership' ? h.owner : action === 'edit-settings' && area === 'billing' && h.billing) }));
vi.mock('@/components/settings/settings-draft', () => ({ useSettingsDraft: (section: string, draft: (typeof h.drafts)[string]) => { h.drafts[section] = draft; } }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => h.confirm }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatDate: (value: string) => value.slice(0, 10) }) }));

import en from '../../../messages/en.json';
import { LINE_REASONS } from '@/lib/voice/config';
import type { VoiceLineRequestView } from '@/lib/voice/line-requests';
import type { VoiceLineView } from '@/lib/voice/settings';
import { LineRelease, LineRequest, LinesEnd, refusal, type VoiceLinesPage } from './line-onboarding';
import { lineChange, VoiceLines, VoiceLinesView } from './voice-lines';

const texts = en.Voice.lines;
const LINE: VoiceLineView = {
  id: 'l1', label: 'Front desk', phone_number: '918012345678', status: 'active', agent: { id: 'a1', name: 'Mira' }, agent_answers: true,
  stage: 'live', fallback: 'message', forward_number: null, forward_tested: false, release_requested_at: null, rent_paid_to: null,
};
const REQUEST: VoiceLineRequestView = {
  id: 'r1', status: 'submitted', stage: 'requested', label: 'Front desk', legal_name: 'Asha Clinic LLP', document_type: 'gst', area: null, reason_code: null, not_regulated: true,
  created_at: '2027-01-02T10:00:00.000Z',
};
const PAGE: VoiceLinesPage = { lines: [LINE], agents: [{ id: 'a1', name: 'Mira' }], request: null, former_lines: [], rent_paise: null };
const html = (node: ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={(error) => { throw error; }}>{node}</NextIntlClientProvider>);
const view = (page: Partial<VoiceLinesPage> = {}) => html(<VoiceLinesView page={{ ...PAGE, ...page }} onRetry={() => {}} onPage={() => {}} />);

type Props = Record<string, unknown> & { children?: ReactNode };
type Found = { type: unknown; props: Props };
/** A component with its own state. `all` renders it again; `one` finds by a property, `button` by its words. */
function mount<P>(component: (props: P) => ReactNode, props: P) {
  const cells: unknown[] = [];
  const all = (): Found[] => {
    Object.assign(h, { on: true, cells, at: 0 });
    const found: Found[] = [];
    const walk = (node: ReactNode): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object' || !('props' in node)) return;
      const element = node as ReactElement<Props>;
      found.push(element);
      walk(element.props.children);
    };
    try { walk(component(props)); } finally { h.on = false; }
    return found;
  };
  const one = (key: string, value?: unknown) => all().find((e) => key in e.props && (value === undefined || e.props[key] === value))?.props;
  const button = (words: string) => all().find((e) => [e.props.children].flat().includes(words) && 'className' in e.props)?.props;
  return { all, one, button };
}
/** The row of a line is not exported: it is taken out of the list. */
const rowOf = (line: VoiceLineView, onPage: () => void) => {
  const list = mount(VoiceLinesView, { page: { ...PAGE, lines: [line] }, onRetry: () => {}, onPage }).all().find((e) => 'line' in e.props)!;
  return mount(list.type as (props: Props) => ReactNode, list.props);
};
/** The words that stand directly in an element. */
const words = (props: Props | undefined) => [props?.children].flat(9).filter((child) => typeof child === 'string').join('');
const call = (props: Props | undefined, name: string, value?: unknown) => (props![name] as (value?: unknown) => void)(value);
const type = (props: Props | undefined, value: string) => call(props, 'onChange', { target: { value } });
const submit = (props: Props | undefined) => call(props, 'onSubmit', { preventDefault: () => {} });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const answer = (status: number, body: unknown = {}) => h.fetch.mockResolvedValueOnce(Response.json(body, { status }));
const sent = (n = 0) => { const [url, init] = h.fetch.mock.calls[n]; return [init.method, url, init.body && JSON.parse(init.body)]; };

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(h, { owner: true, billing: true, confirm: true, focused: [], drafts: {} });
  vi.stubGlobal('document', { getElementById: (id: string) => ({ focus: () => { h.focused.push(id); } }) });
});

describe('with the switch off', () => {
  it('nothing new is shown, a refusal keeps its one sentence, and a save does not read the page again', async () => {
    const { id, label, phone_number, status, agent, agent_answers } = LINE;
    const old = { id, label, phone_number, status, agent, agent_answers };
    const page = { lines: [{ ...old, agent_answers: false }], agents: PAGE.agents };
    const shown = html(<VoiceLinesView page={page} onRetry={() => {}} onPage={() => {}} />);
    expect(shown).toContain('Calls to this number are refused. Its agent is off or does not answer calls.');
    expect(shown).toContain('Active');
    for (const text of [texts.request.title, texts.release.title, texts.release.ownerOnly, texts.fallback.title, texts.notEmergency]) expect(shown).not.toContain(text);

    // Nor does the page ask before a changed line is left.
    const row = rowOf({ ...old, agent_answers: false }, vi.fn());
    type(row.one('id', 'voice-line-l1-label'), 'Shop');
    row.all();
    expect(h.drafts['voice:line-l1'].dirty).toBe(false);

    h.fetch.mockImplementation(async (_url: string, init: { method?: string }) => Response.json(init.method ? { line: { ...old, label: 'Shop' } } : page));
    const lines = mount(VoiceLines, {});
    lines.all();
    await settle();
    (lines.one('onPage')!.onPage as (change: (page: VoiceLinesPage) => VoiceLinesPage) => void)((now) => ({ ...now, lines: [{ ...old, label: 'Shop' }] }));
    expect((lines.one('onPage')!.page as VoiceLinesPage).lines[0].label).toBe('Shop');
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('the request form', () => {
  const onPage = vi.fn();
  const form = (page: Partial<VoiceLinesPage> = {}) => {
    const it = mount(LineRequest, { page: { ...PAGE, ...page }, onPage });
    call(it.button(page.request ? texts.request.askAgain : texts.request.title), 'onClick');
    return it;
  };
  const fill = (it: ReturnType<typeof form>) => {
    type(it.one('id', 'voice-line-request-label'), ' Shop ');
    type(it.one('id', 'voice-line-request-legal_name'), 'Asha Clinic LLP');
    call(it.one('value', ''), 'onValueChange', 'no');
    call(it.one('id', 'voice-line-request-ack'), 'onCheckedChange', true);
  };

  it('names what is missing, moves the focus there, and sends nothing', () => {
    const it = form();
    it.all();
    expect(h.focused).toEqual(['voice-line-request-label']);
    submit(it.one('onSubmit'));
    expect(it.one('id', 'voice-line-request-label')).toMatchObject({ 'aria-invalid': true, 'aria-describedby': 'voice-line-request-label-error' });
    type(it.one('id', 'voice-line-request-label'), 'Shop');
    type(it.one('id', 'voice-line-request-legal_name'), 'Asha');
    submit(it.one('onSubmit'));
    expect(it.one('id', 'voice-line-request-sector-error')!.children).toBe(texts.request.sectorRequired);
    expect(h.focused.at(-1)).toBe('voice-line-request-sector');
    call(it.one('value', ''), 'onValueChange', 'no');
    submit(it.one('onSubmit'));
    expect(it.one('id', 'voice-line-request-ack-error')!.children).toBe(texts.request.ackRequired);
    expect(h.focused.at(-1)).toBe('voice-line-request-ack');
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('a business in a regulated sector reads why not, and cannot send', () => {
    const it = form();
    fill(it);
    call(it.one('value', 'no'), 'onValueChange', 'yes');
    expect(words(it.one('data-line-sector', 'refused'))).toBe(texts.request.sectorRefused);
    expect(it.button(texts.request.send)).toBeUndefined();
    submit(it.one('onSubmit'));
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('two clicks send one request, and the answer goes into the page', async () => {
    const it = form();
    fill(it);
    answer(201, { request: REQUEST });
    const props = it.one('onSubmit');
    submit(props);
    submit(props);
    await settle();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual(['POST', '/api/voice/lines/requests', { label: 'Shop', legal_name: 'Asha Clinic LLP', document_type: 'gst', area: null, emergency_ack: true, not_regulated: true }]);
    expect(onPage.mock.lastCall![0](PAGE).request).toEqual(REQUEST);
    expect(it.one('onSubmit')).toBeUndefined();
    expect(h.focused.at(-1)).toBe('voice-line-request');
  });

  it.each([
    [409, 'request_open', texts.request.errors.request_open], [429, 'too_many', texts.request.errors.too_many], [402, 'plan_required', texts.request.errors.plan_required],
    [400, 'invalid', texts.request.errors.invalid], [403, undefined, texts.problems.forbidden], [429, undefined, texts.problems.slow_down], [500, undefined, texts.problems.failed],
  ])('%s %s has its own sentence, the typed text stays, and the page is read again', async (status, code, sentence) => {
    const it = form();
    fill(it);
    h.focused = [];
    answer(status, { error: code ?? 'x', code });
    submit(it.one('onSubmit'));
    await settle();
    expect(words(it.one('data-line-error'))).toBe(sentence);
    // Next to the buttons, inside the form.
    expect([it.one('onSubmit')!.children].flat(9)).toContainEqual(expect.objectContaining({ props: expect.objectContaining({ 'data-line-error': expect.any(String) }) }));
    expect(h.focused.at(-1)).toBe(code === 'invalid' ? 'voice-line-request-label' : undefined);
    expect(it.one('id', 'voice-line-request-label')!.value).toBe(' Shop ');
    expect(it.one('id', 'voice-line-request-ack')!.checked).toBe(true);
    expect(onPage).toHaveBeenCalledTimes(1);
    expect(onPage.mock.lastCall![0](PAGE)).toBe(PAGE);
  });

  it('shows the price only when there is one', () => {
    const price = (rent_paise: number | null) => form({ rent_paise }).one('data-line-price')?.children;
    expect(price(5000)).toBe('A number costs ₹50.00 a month from your calling balance (without GST). The first month is taken when the number goes live, so add money before that.');
    expect(price(null)).toBeUndefined();
  });

  it('takes a request back after a question, and says when it is already closed', async () => {
    const it = mount(LineRequest, { page: { ...PAGE, request: REQUEST }, onPage });
    h.confirm = false;
    call(it.button(texts.request.cancel), 'onClick');
    await settle();
    expect(h.fetch).not.toHaveBeenCalled();
    h.confirm = true;
    answer(409, { code: 'request_closed' });
    call(it.button(texts.request.cancel), 'onClick');
    await settle();
    expect(words(it.one('data-line-error'))).toBe(texts.request.errors.request_closed);
    answer(200, { ok: true });
    call(it.button(texts.request.cancel), 'onClick');
    await settle();
    expect(sent(1)).toEqual(['DELETE', '/api/voice/lines/requests/r1', undefined]);
    expect(onPage.mock.lastCall![0]({ ...PAGE, request: REQUEST }).request).toBeNull();
  });
});

describe('how a request stands', () => {
  it.each([
    ['submitted', 'requested'], ['checking', 'checking'], ['needs_customer', 'needs_customer'], ['approved', 'connecting'], ['rejected', 'rejected'],
  ] as const)('%s is said in words, and only a refused one can be asked again', (status, stage) => {
    const shown = view({ lines: [], request: { ...REQUEST, status, stage } });
    expect(shown).toContain(texts.request.progress[status]);
    expect(shown).toContain(texts.stages[stage]);
    expect(shown.includes(texts.request.askAgain)).toBe(status === 'rejected');
    expect(shown.includes(texts.request.cancel)).toBe(status !== 'rejected');
  });
  it('an open request from before the sector question says what to do; a closed one does not', () => {
    const old = (status: VoiceLineRequestView['status']) => view({ request: { ...REQUEST, status, not_regulated: false } });
    expect(old('checking')).toContain(texts.request.sectorMissing);
    expect(old('rejected')).not.toContain(texts.request.sectorMissing);
    expect(view({ request: REQUEST })).not.toContain(texts.request.sectorMissing);
  });
  it('every reason has a sentence, and a code nobody knows gets the general one', () => {
    const reason = (reason_code: string | null) => view({ request: { ...REQUEST, status: 'needs_customer', stage: 'needs_customer', reason_code } });
    for (const code of LINE_REASONS) expect(reason(code)).toContain(texts.request.reasons[code]);
    for (const code of ['something_new', null]) expect(reason(code)).toContain(texts.request.reasons.other);
  });
});

describe('what callers hear', () => {
  it('sends the choice and the phone only when they changed; an empty phone is sent as none', () => {
    const forward = { ...LINE, fallback: 'forward' as const, forward_number: '919876543210' };
    expect(lineChange(LINE, 'Front desk', 'a1', { fallback: 'message', phone: '' })).toBeNull();
    expect(lineChange(LINE, 'Front desk', 'a1', { fallback: 'forward', phone: ' 98765 43210 ' })).toEqual({ fallback: 'forward', forward_number: '98765 43210' });
    expect(lineChange(LINE, 'Front desk', 'a1', { fallback: 'forward', phone: '' })).toEqual({ fallback: 'forward' });
    expect(lineChange(forward, 'Front desk', 'a1', { fallback: 'forward', phone: '+919876543210' })).toBeNull();
    expect(lineChange(forward, 'Front desk', 'a1', { fallback: 'forward', phone: '' })).toEqual({ forward_number: null });
    expect(lineChange(forward, 'Front desk', 'a1', { fallback: 'message', phone: '+919876543210' })).toEqual({ fallback: 'message' });
    expect(lineChange(forward, 'Front desk', 'a1', { fallback: 'message', phone: '123' })).toEqual({ fallback: 'message' });
    expect(lineChange(forward, 'Front desk', 'a1', { fallback: 'message', phone: '' })).toEqual({ fallback: 'message', forward_number: null });
  });
  it('calls a phone tested only when it is, and shows no phone with the message', () => {
    const forward = { ...LINE, fallback: 'forward' as const, forward_number: '919876543210' };
    expect(view({ lines: [forward] })).toContain(texts.fallback.untested);
    expect(view({ lines: [{ ...forward, forward_tested: true }] })).toContain(texts.fallback.tested);
    expect(view()).not.toContain(texts.fallback.phone);
    expect(view({ lines: [{ ...LINE, agent_answers: false }] })).toContain(texts.notAnswered);
  });

  it('a number that is not in use says so by its status, also while it is unpaid or given back', () => {
    const shown = (status: VoiceLineView['status'], stage: VoiceLineView['stage']) => view({ lines: [{ ...LINE, status, stage, release_requested_at: stage === 'giving_back' ? '2027-01-02T10:00:00.000Z' : null }] });
    for (const stage of ['paused', 'unpaid', 'giving_back'] as const) expect(shown('paused', stage)).toContain(texts.about.paused);
    for (const stage of ['connecting', 'giving_back'] as const) expect(shown('pending', stage)).toContain(texts.about.connecting);
    for (const stage of ['live', 'unpaid', 'giving_back'] as const) expect(shown('active', stage)).not.toContain('data-line-about');
  });
  it('a phone that is stored stays visible with the message, and can be removed', async () => {
    const it = rowOf({ ...LINE, forward_number: '919876543210' }, vi.fn());
    expect(it.all().some((e) => 'data-line-stored-phone' in e.props)).toBe(true);
    call(it.button(texts.fallback.remove), 'onClick');
    expect(it.one('role', 'status')!.children).toBe(texts.fallback.removing);
    expect(h.focused).toEqual(['voice-line-l1-save']);
    answer(200, { line: LINE });
    submit(it.one('onSubmit'));
    await settle();
    expect(sent()).toEqual(['PATCH', '/api/voice/lines/l1', { forward_number: null }]);
  });
  it('unsaved changes are known to the page, which can save or drop them; an empty name is not saved', async () => {
    const it = rowOf(LINE, vi.fn()), draft = () => { it.all(); return h.drafts['voice:line-l1']; };
    expect(draft().dirty).toBe(false);
    call(it.all().find((e) => e.props.value === 'message' && 'onValueChange' in e.props)!.props, 'onValueChange', 'forward');
    type(it.one('id', 'voice-line-l1-label'), ' ');
    expect(draft().dirty).toBe(true);
    await draft().save();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(it.one('data-line-error')!.children).toBe(texts.errors.invalid);
    draft().discard();
    expect(draft().dirty).toBe(false);
    expect(it.one('id', 'voice-line-l1-label')!.value).toBe('Front desk');
    type(it.one('id', 'voice-line-l1-label'), 'Shop');
    answer(200, { line: { ...LINE, label: 'Shop' } });
    await draft().save();
    expect(sent()).toEqual(['PATCH', '/api/voice/lines/l1', { label: 'Shop' }]);
  });
  it.each([
    [400, 'invalid_forward_number', 'phone'], [400, 'forward_number_required', 'phone'], [429, 'too_many', 'phone'], [400, 'invalid', 'label'],
  ] as const)('%s %s stands at its field, which keeps the text and gets the focus', async (status, code, field) => {
    const onPage = vi.fn(), it = rowOf({ ...LINE, fallback: 'forward', forward_number: '919876543210', forward_tested: true }, onPage);
    type(it.one('id', 'voice-line-l1-phone'), '98765 43211');
    expect(it.one('data-line-tested')!['data-line-tested']).toBe(false);
    answer(status, { code });
    submit(it.one('onSubmit'));
    await settle();
    expect(sent()).toEqual(['PATCH', '/api/voice/lines/l1', { forward_number: '98765 43211' }]);
    expect(it.one('data-line-error', code)!.children).toBe(texts.errors[code]);
    expect(it.one('id', `voice-line-l1-${field}`)).toMatchObject({ 'aria-invalid': true, 'aria-describedby': expect.stringContaining('voice-line-l1-error') });
    expect(it.one('id', 'voice-line-l1-phone')!.value).toBe('98765 43211');
    expect(h.focused).toEqual([`voice-line-l1-${field}`]);
    expect(onPage).toHaveBeenCalledTimes(1);
  });
  it('a line that is gone, or no answer, has a sentence too', () => {
    expect(refusal({ status: 404, code: 'not_found' }, [])).toBe('not_found');
    expect(refusal({ status: 0 }, [])).toBe('failed');
    expect(refusal({ status: 401 }, [])).toBe('forbidden');
  });
});

describe('rent', () => {
  it('says the next day or since when it is unpaid, and nothing without rent', () => {
    vi.useFakeTimers({ now: new Date('2027-02-01T20:00:00Z'), toFake: ['Date'] });
    try {
      // 1:30 at night on 2 February in India.
      const rent = (rent_paid_to: string | null, rent_paise: number | null = 5000) => view({ lines: [{ ...LINE, rent_paid_to }], rent_paise });
      expect(rent('2027-02-02')).toContain('Next payment: 2027-02-02. ₹50.00 a month from your calling balance (without GST).');
      expect(rent('2027-02-01')).toContain('The monthly price is unpaid since 2027-02-01.');
      expect(rent('2027-02-01')).toContain('href="/settings?tab=plan"');
      h.billing = false;
      expect(rent('2027-02-01')).not.toContain('href=');
      expect(rent('2027-02-01')).toContain(texts.rent.rules);
      expect(rent(null)).not.toContain('data-line-rent=');
      expect(rent('2027-02-01', null)).not.toContain('data-line-rent');
    } finally { vi.useRealTimers(); }
  });
});

describe('giving a number back', () => {
  const onLine = vi.fn();
  const release = (line: Partial<VoiceLineView> = {}) => mount(LineRelease, { line: { ...LINE, ...line }, rent: false, onLine });
  it('needs the last 4 digits; a wrong answer keeps them, the right one closes the form', async () => {
    const it = release();
    call(it.button(texts.release.title), 'onClick');
    type(it.one('id', 'voice-line-l1-release-last4'), '567');
    expect(it.button(texts.release.confirm)!.disabled).toBe(true);
    type(it.one('id', 'voice-line-l1-release-last4'), '1111');
    answer(400, { code: 'last4_mismatch' });
    submit(it.one('onSubmit'));
    await settle();
    expect(it.one('data-line-error')!.children).toBe(texts.release.last4_mismatch);
    expect(it.one('id', 'voice-line-l1-release-last4')).toMatchObject({ value: '1111', 'aria-invalid': true });
    type(it.one('id', 'voice-line-l1-release-last4'), '5678');
    const line = { ...LINE, stage: 'giving_back', release_requested_at: '2027-01-02T10:00:00.000Z' };
    answer(200, { line });
    const props = it.one('onSubmit');
    submit(props);
    submit(props);
    await settle();
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(sent(1)).toEqual(['POST', '/api/voice/lines/l1/release', { last4: '5678' }]);
    expect(onLine).toHaveBeenLastCalledWith(line);
    expect(it.one('onSubmit')).toBeUndefined();
  });
  it('the owner can keep it until we act', async () => {
    const it = release({ release_requested_at: '2027-01-02T10:00:00.000Z' });
    answer(200, { line: LINE });
    call(it.button(texts.release.keep), 'onClick');
    await settle();
    expect(sent()).toEqual(['POST', '/api/voice/lines/l1/release', { cancel: true }]);
    expect(h.success).toHaveBeenCalledWith(texts.release.kept);
  });
  it('an admin reads that only the owner can, and gets no button', () => {
    h.owner = false;
    expect(view()).toContain(texts.release.ownerOnly);
    expect(view()).not.toContain(texts.release.title + '</button>');
    const asked = view({ lines: [{ ...LINE, release_requested_at: '2027-01-02T10:00:00.000Z' }] });
    expect(asked).toContain(texts.release.ownerOnlyKeep);
    expect(asked).not.toContain(texts.release.keep + '</button>');
  });
  it('lists the numbers given back', () => {
    const shown = html(<LinesEnd page={{ ...PAGE, former_lines: [{ id: 'f1', label: 'Old shop', phone_number: '918087654321', stage: 'given_back' }] }} />);
    expect(shown).toContain('+918087654321');
    expect(shown).toContain(texts.stages.given_back);
    expect(shown).toContain(texts.notEmergency);
  });
});

describe('what giving back says about the price', () => {
  it.each([true, false])('is said only for a number with a price: %s', (rent) => {
    for (const release_requested_at of [null, '2027-01-02T10:00:00.000Z']) {
      const it = mount(LineRelease, { line: { ...LINE, release_requested_at }, rent, onLine: vi.fn() });
      if (!release_requested_at) call(it.button(texts.release.title), 'onClick');
      expect(it.all().some((e) => words(e.props).includes(texts.release.rent))).toBe(rent);
    }
  });
});

describe('reading the page again', () => {
  it('an older answer that comes late is dropped', async () => {
    answer(200, PAGE);
    const lines = mount(VoiceLines, {});
    lines.all();
    await settle();
    const change = lines.one('onPage')!.onPage as (change: (page: VoiceLinesPage) => VoiceLinesPage) => void;
    const late: ((response: Response) => void)[] = [];
    h.fetch.mockImplementation(() => new Promise((resolve) => { late.push(resolve); }));
    change((page) => page);
    change((page) => ({ ...page, request: REQUEST }));
    late[1](Response.json({ ...PAGE, request: REQUEST }));
    await settle();
    late[0](Response.json(PAGE));
    await settle();
    expect((lines.one('onPage')!.page as VoiceLinesPage).request).toEqual(REQUEST);
  });
  it('a change is shown at once and read again; a read that fails keeps it', async () => {
    answer(200, PAGE);
    const lines = mount(VoiceLines, {});
    lines.all();
    await settle();
    const change = lines.one('onPage')!.onPage as (change: (page: VoiceLinesPage) => VoiceLinesPage) => void;
    answer(500);
    change((page) => ({ ...page, request: REQUEST }));
    expect((lines.one('onPage')!.page as VoiceLinesPage).request).toEqual(REQUEST);
    await settle();
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect((lines.one('onPage')!.page as VoiceLinesPage).request).toEqual(REQUEST);
  });
});
