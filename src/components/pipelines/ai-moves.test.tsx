// v3.4-d: the steps the AI may take (Manage pipeline) and the moves it made (the lead's panel).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn(), can: true, feature: true, error: vi.fn(), focused: [] as string[] }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', () => {
  const t = (key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key);
  return { useTranslations: () => t, useFormatter: () => ({ dateTime: (date: Date) => date.toISOString() }) };
});
vi.mock('sonner', () => ({ toast: { error: h.error, success: vi.fn() } }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => h.can }));
vi.mock('@/hooks/use-feature', () => ({ useFeature: () => h.feature }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.stubGlobal('document', { getElementById: (id: string) => ({ focus: () => h.focused.push(id) }) });

import { elements, find, labelled, text } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { AiMovesSection, DealAiMoves, moveProblems, nextMove, useAiMoves } from './ai-moves';

const STAGES = ['a', 'b', 'c'].map((id) => ({ id, name: id.toUpperCase() }));
const step = (from_stage_id: string, to_stage_id: string, when = 'asks for a price') => ({ from_stage_id, to_stage_id, when });
const answer = (body: unknown, status = 200) => Response.json(body, { status });

beforeEach(() => { Object.assign(h, { can: true, feature: true, focused: [] }); h.fetch.mockReset(); h.error.mockReset(); });

async function open(moves = [step('a', 'b')], available = true) {
  h.fetch.mockResolvedValueOnce(answer({ available, moves }));
  const page = mount(() => { const state = useAiMoves('p1', true); return { state, node: AiMovesSection({ state, stages: STAGES, disabled: false }) }; });
  await page.settle();
  const drawn = () => elements(page.result().node);
  return {
    drawn, words: () => text(page.result().node), state: () => page.result().state,
    act: async (run: () => unknown) => { const value = run(); await page.settle(); return value; },
    button: (label: string) => find(drawn(), 'Button', (p) => p['aria-label'] === label || text(p.children).trim() === label),
    whens: () => drawn().filter((e) => e.name === 'Textarea'),
    save: async () => { const done = page.result().state.save(); const ok = await done; await page.settle(); return ok; },
  };
}
const click = (button: ReturnType<typeof find>) => (button!.props.onClick as () => void)();
const type = (field: { props: Record<string, unknown> }, value: string) => (field.props.onChange as (e: unknown) => void)({ target: { value } });

describe('rules of the list', () => {
  it('names what the server would refuse', () => {
    expect(moveProblems([step('a', 'a'), step('a', 'b'), step('a', 'b'), step('b', 'c', '  ')])).toEqual(['same', null, 'duplicate', 'whenMissing']);
    expect(moveProblems('bcdefgh'.split('').map((to) => step('a', to)))).toEqual([null, null, null, null, null, null, 'fromLimit']);
  });
  it('starts a new step with a pair that is still free, and stops at the limits', () => {
    expect(nextMove(STAGES, [])).toEqual(step('a', 'b', ''));
    expect(nextMove(STAGES, [step('a', 'b')])).toEqual(step('b', 'c', ''));
    expect(nextMove(STAGES, [step('a', 'b'), step('b', 'c')])).toEqual(step('a', 'c', ''));
    expect(nextMove(STAGES.slice(0, 1), [])).toBeNull();
    const many = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, name: `S${i}` }));
    const six = many.slice(1, 7).map((to) => step('s0', to.id));
    expect(nextMove(many, six)!.from_stage_id).toBe('s1');
    expect(nextMove(many, Array.from({ length: 20 }, () => step('s1', 's2')))).toBeNull();
  });
});

describe('Manage pipeline', () => {
  it('shows nothing while the switch is off, and Save has nothing to send', async () => {
    const page = await open([step('a', 'b')], false);
    expect(page.drawn()).toEqual([]);
    expect(await page.save()).toBe(true);
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('adds and removes a step and saves the whole list, on one line', async () => {
    const page = await open();
    expect(page.words()).toContain('count {"count":1,"max":20}');
    await page.act(() => click(page.button('add')));
    await page.act(() => type(page.whens()[1], ' is ready\nto  buy '));
    h.fetch.mockResolvedValueOnce(answer({ available: true, moves: [step('a', 'b'), step('b', 'c', 'is ready to buy')] }));
    expect(await page.save()).toBe(true);
    expect(h.fetch).toHaveBeenLastCalledWith('/api/pipelines/p1/ai-moves', expect.objectContaining({ method: 'PUT',
      body: JSON.stringify({ moves: [step('a', 'b'), step('b', 'c', 'is ready to buy')] }) }));
    // Saved: nothing more to send.
    expect(await page.save()).toBe(true);
    expect(h.fetch).toHaveBeenCalledTimes(2);
    await page.act(() => click(page.button('remove')));
    h.fetch.mockResolvedValueOnce(answer({ available: true, moves: [step('b', 'c', 'is ready to buy')] }));
    await page.save();
    expect(h.fetch.mock.lastCall![1].body).toBe(JSON.stringify({ moves: [step('b', 'c', 'is ready to buy')] }));
  });

  it('does not send a step without a "when", and goes to it', async () => {
    const page = await open([]);
    expect(page.words()).toContain('empty');
    await page.act(() => click(page.button('add')));
    expect(page.words()).not.toContain('whenMissing');
    expect(await page.save()).toBe(false);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(page.words()).toContain('whenMissing');
    expect(h.focused).toEqual([page.whens()[0].props.id]);
    expect(page.whens()[0].props['aria-describedby']).toBe(find(page.drawn(), 'p', (p) => p.role === 'alert')!.props.id);
  });

  it.each([[400, 'refused'], [429, 'rateLimited'], [500, 'saveFailed']])('a refusal %i is told and keeps what was typed', async (status, key) => {
    const page = await open();
    await page.act(() => type(page.whens()[0], 'changed'));
    h.fetch.mockResolvedValueOnce(answer({}, status as number));
    expect(await page.save()).toBe(false);
    expect(h.error).toHaveBeenCalledWith(key);
    expect(page.whens()[0].props.value).toBe('changed');
  });

  it('403 locks the list as it was saved, 404 hides it, so the rest of the window can still be saved', async () => {
    const page = await open();
    await page.act(() => type(page.whens()[0], 'changed'));
    h.fetch.mockResolvedValueOnce(answer({}, 403));
    expect(await page.save()).toBe(false);
    expect(page.whens()[0].props).toMatchObject({ value: 'asks for a price', disabled: true });
    expect(await page.save()).toBe(true);
    const gone = await open();
    await gone.act(() => click(gone.button('remove')));
    h.fetch.mockResolvedValueOnce(answer({}, 404));
    expect(await gone.save()).toBe(false);
    expect(gone.drawn()).toEqual([]);
    expect(await gone.save()).toBe(true);
  });

  it.each([['can', false, true], ['feature', true, false]])('a member without the permission (%s) only reads', async (_, can, feature) => {
    Object.assign(h, { can, feature });
    const page = await open();
    expect(page.words()).toContain('readOnly');
    expect(page.whens()[0].props.disabled).toBe(true);
    expect(page.button('add') ?? page.button('remove')).toBeUndefined();
  });

  it('a deleted stage takes its steps along, with nothing to save', async () => {
    const page = await open([step('a', 'b'), step('b', 'c'), step('a', 'c')]);
    await page.act(() => page.state().stageRemoved('b'));
    expect(page.whens()).toHaveLength(1);
    expect(await page.save()).toBe(true);
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('offers to load again after a failure', async () => {
    h.fetch.mockResolvedValueOnce(answer({}, 500));
    const page = await open([step('a', 'b')]);
    expect(page.words()).toContain('loadFailed');
    await page.act(() => click(page.button('retry')));
    expect(page.whens()).toHaveLength(1);
  });

  it('names each field: a label for its id, a group per step, a name for the button', async () => {
    const drawn = (await open()).drawn();
    const labels = drawn.filter((e) => e.name === 'Label').map((e) => e.props.htmlFor);
    for (const field of drawn.filter((e) => e.name === 'OptionSelect' || e.name === 'Textarea')) expect(labels).toContain(field.props.id);
    expect(drawn.some((e) => e.props.role === 'group' && labelled('step {"n":1}')(e.props))).toBe(true);
  });
});

describe('the moves on the lead', () => {
  const show = async (response: Response | Error) => {
    if (response instanceof Error) h.fetch.mockRejectedValueOnce(response); else h.fetch.mockResolvedValueOnce(response);
    const page = mount(() => DealAiMoves({ dealId: 'd1' }));
    await page.settle();
    return elements(page.result()).filter((e) => e.name === 'ActivityRow').map((e) => [e.props.text, e.props.when]);
  };
  it('one line each with its time, also when a stage was deleted', async () => {
    const at = '2027-04-21T10:00:00.000Z';
    expect(await show(answer({ deal: { ai_moves: [{ from: 'New', to: 'Won over', at }, { from: null, to: 'New', at }] } })))
      .toEqual([['moved {"from":"New","to":"Won over"}', at], ['movedUnknown', at]]);
    expect(h.fetch).toHaveBeenCalledWith('/api/deals/d1', { cache: 'no-store' });
  });
  it('nothing without a move, or when they cannot be read', async () => {
    for (const response of [answer({ deal: {} }), answer({}, 404), new Error('offline')]) expect(await show(response)).toEqual([]);
  });
});
