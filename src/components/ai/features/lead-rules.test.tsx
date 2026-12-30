// v3.4-a: the scoring rules on the AI page: hidden while the switch is off, limits, what is sent, refusals. No DOM: see src/test/hook-runner.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn(), success: vi.fn(), error: vi.fn(), draft: { current: null as null | { dirty: boolean; save: () => Promise<unknown>; discard: () => void } } }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key, useFormatter: () => ({ number: (n: number) => (n > 0 ? `+${n}` : String(n)) }) }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));
vi.mock('@/components/settings/settings-draft', () => ({ useSettingsDraft: (_id: string, draft: never) => { h.draft.current = draft; } }));

import { computeLeadScore, type QualificationFlags } from '@/lib/ai/assess/classify';
import type { LeadRule } from '@/lib/ai/assess/lead-rules-contract';
import { elements, text } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { BUILT_IN_POINTS, LeadRules } from './lead-rules';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const rule = (patch: Partial<LeadRule> = {}): LeadRule => ({ text: 'mentions a budget', points: 10, enabled: true, ...patch });
const puts = () => h.authFetch.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => JSON.parse(init.body));

async function open({ answer = {}, rules = [] as LeadRule[], status = 200, put = null as Response | null, assessmentOn = true } = {}) {
  const base = { available: true, assessment: 'on', hot_from: 70, rules, ...answer };
  h.authFetch.mockImplementation(async (_url: string, init?: RequestInit) => (init?.method === 'PUT'
    ? put?.clone() ?? json({ ...base, ...JSON.parse(init.body as string) }) : json(status === 200 ? base : {}, status)));
  const props = { assessmentOn };
  const page = mount(() => LeadRules(props));
  await page.settle();
  const drawn = () => elements(page.result());
  const act = (run: () => void) => { run(); page.rerender(); };
  const inputs = () => drawn().filter((e) => e.name === 'Textarea').map((e) => e.props);
  const points = () => drawn().filter((e) => e.name === 'OptionSelect').map((e) => e.props as unknown as { value: string; disabled: boolean; options: { value: string }[]; onValueChange: (v: string) => void });
  return {
    page, props, drawn, inputs, points,
    type: (i: number, value: string) => act(() => (inputs()[i].onChange as (e: unknown) => void)({ target: { value } })),
    pick: (i: number, value: string) => act(() => points()[i].onValueChange(value)),
    toggle: (i: number, on: boolean) => act(() => (drawn().filter((e) => e.name === 'Switch')[i].props.onCheckedChange as (on: boolean) => void)(on)),
    /** Presses the button that shows or is labelled with this text. */
    press: (label: string, i = 0) => act(() => (drawn().filter((e) => (e.name === 'Button' || e.name === 'button')
      && (e.props['aria-label'] === label || text(e.props.children).trim() === label))[i].props.onClick as () => void)()),
    alerts: () => drawn().filter((e) => e.props.role === 'alert').map((e) => text(e.props.children)),
    status: () => drawn().filter((e) => e.props.role === 'status').map((e) => text(e.props.children)),
    async save() { await h.draft.current!.save(); await page.settle(); page.rerender(); },
  };
}

beforeEach(() => { for (const fn of [h.authFetch, h.success, h.error]) fn.mockReset(); });

describe('the scoring rules', () => {
  it('draws nothing while the switch is off or the member may not see them, also with rules stored', async () => {
    expect((await open({ answer: { available: false }, rules: [rule()] })).page.result()).toBeNull();
    expect(h.draft.current!.dirty).toBe(false);
    expect((await open({ status: 403 })).page.result()).toBeNull();
  });

  it('offers a new try when they could not be loaded', async () => {
    const page = await open({ status: 500 });
    const error = page.drawn().find((e) => e.name === 'InlineError')!;
    h.authFetch.mockImplementation(async () => json({ available: true, assessment: 'on', hot_from: 70, rules: [rule()] }));
    (error.props.onRetry as () => void)();
    await page.page.settle();
    expect(page.inputs().map((p) => p.value)).toEqual(['mentions a budget']);
  });

  it('adds, edits, switches off and removes, and sends the whole list with only the known keys', async () => {
    const page = await open({ rules: [rule(), rule({ text: 'names a date' })] });
    expect(h.draft.current!.dirty).toBe(false);
    page.press('remove');
    page.toggle(0, false);
    page.press('add');
    page.type(1, '  asks\tfor  a\nquantity ');
    page.pick(1, '-20');
    expect(h.draft.current!.dirty).toBe(true);
    await page.save();
    expect(puts()).toEqual([{ rules: [rule({ text: 'names a date', enabled: false }), rule({ text: 'asks for a quantity', points: -20 })] }]);
    expect(h.success).toHaveBeenCalledWith('saved');
    expect(h.draft.current!.dirty).toBe(false);
  });

  it('can clear the list, and take back what was not saved', async () => {
    const page = await open({ rules: [rule()] });
    page.press('remove');
    h.draft.current!.discard();
    page.page.rerender();
    expect(page.inputs()).toHaveLength(1);
    page.press('remove');
    await page.save();
    expect(puts()).toEqual([{ rules: [] }]);
  });

  it('offers -20 to 20 points without 0, ready examples once, and stops at five', async () => {
    const page = await open();
    page.press('example', 3);
    expect(page.points()[0]).toMatchObject({ value: '-10' });
    const values = page.points()[0].options.map((o) => Number(o.value));
    expect([values.length, Math.max(...values), Math.min(...values), values.includes(0)]).toEqual([40, 20, -20, false]);
    expect(page.drawn().filter((e) => e.name === 'button')).toHaveLength(3);
    for (let i = 0; i < 4; i++) page.press('add');
    expect(page.inputs()).toHaveLength(5);
    expect(page.drawn().some((e) => e.name === 'button' || text(e.props.children).trim() === 'add')).toBe(false);
  });

  it('says a sentence is too long at once and too short when saving, and sends neither', async () => {
    const page = await open();
    page.press('add');
    expect(page.alerts()).toEqual([]);
    page.type(0, 'ab');
    await page.save();
    expect(page.alerts()).toEqual(['tooShort']);
    expect(page.inputs()[0]).toMatchObject({ 'aria-invalid': true });
    // Counted as the server counts: an emoji is one character.
    page.type(0, '🙂'.repeat(120));
    expect(page.alerts()).toEqual([]);
    page.type(0, 'a'.repeat(121));
    expect(page.alerts()).toEqual(['tooLong']);
    await page.save();
    expect(puts()).toEqual([]);
  });

  it.each([[400, 'refused'], [404, 'gone'], [429, 'rateLimited'], [500, 'saveFailed']])('keeps what was typed when the server answers %s', async (status, message) => {
    const page = await open({ rules: [rule()], put: json({ code: 'x' }, status) });
    page.type(0, 'my words');
    await page.save();
    expect(h.error).toHaveBeenCalledWith(message);
    expect(page.inputs()[0]).toMatchObject({ value: 'my words', disabled: false });
    expect(h.draft.current!.dirty).toBe(true);
  });

  it('becomes read-only when the member lost the right meanwhile', async () => {
    const page = await open({ rules: [rule()], put: json({}, 403) });
    page.type(0, 'my words');
    await page.save();
    expect(h.error).toHaveBeenCalledWith('readOnly');
    expect(page.inputs()[0].disabled).toBe(true);
    expect(page.points()[0].disabled).toBe(true);
    expect(page.drawn().filter((e) => e.name === 'Switch').every((e) => e.props.disabled)).toBe(true);
    expect(page.drawn().some((e) => text(e.props.children).trim() === 'add')).toBe(false);
  });

  it('says why no chat is scored, and follows the switch above without losing what was typed', async () => {
    expect((await open()).status()).toEqual([]);
    expect((await open({ answer: { assessment: 'quota' } })).status()).toEqual(['off.quota']);
    expect((await open({ answer: { assessment: 'not_configured' }, assessmentOn: false })).status()).toEqual(['notConfigured']);
    const page = await open({ answer: { assessment: 'feature_off' }, assessmentOn: false, rules: [rule()] });
    expect(page.status()).toEqual(['off.feature_off']);
    page.type(0, 'my words');
    h.authFetch.mockImplementation(async () => json({ available: true, assessment: 'quota', hot_from: 70, rules: [rule()] }));
    page.props.assessmentOn = true;
    page.page.rerender();
    expect(page.status()).toEqual([]);
    await page.page.settle();
    expect(page.status()).toEqual(['off.quota']);
    expect(page.inputs()[0].value).toBe('my words');
  });
});

it('shows the points the code really gives', () => {
  const none: QualificationFlags = {
    asked_price: false, purchase_intent: false, booking_intent: false, timeline_mentioned: false, budget_mentioned: false, decision_maker: false, complaint: false,
  };
  const facts = { openDeal: false, lastInboundAt: null, customerMessages: 0 };
  const now = Date.now();
  const score = (flags = {}, more = {}) => computeLeadScore({ ...none, ...flags }, 'other', { ...facts, ...more }, now);
  const ago = (days: number) => ({ lastInboundAt: new Date(now - days * 86_400_000) });
  // From a score high enough for minus points to show.
  const base = score({ purchase_intent: true });
  const plus = (flags = {}, more = {}) => score({ purchase_intent: true, ...flags }, more) - base;
  expect(BUILT_IN_POINTS).toEqual({
    start: score(), purchase_intent: base - score(), booking_intent: plus({ booking_intent: true }), asked_price: plus({ asked_price: true }),
    timeline_mentioned: plus({ timeline_mentioned: true }), budget_mentioned: plus({ budget_mentioned: true }), decision_maker: plus({ decision_maker: true }),
    openDeal: plus({}, { openDeal: true }), wroteDay: plus({}, ago(0.5)), wroteWeek: plus({}, ago(6)),
    messages15: plus({}, { customerMessages: 15 }), messages5: plus({}, { customerMessages: 5 }), complaint: plus({ complaint: true }),
  });
});
