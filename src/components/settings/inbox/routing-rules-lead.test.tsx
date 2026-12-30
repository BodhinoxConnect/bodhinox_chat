// v3.4-a: the condition on the lead temperature in the routing rules. Lost on a save, the rule would match every chat.
// No DOM: see src/test/hook-runner.ts and src/test/drawn.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));
vi.mock('@/lib/data/client', () => ({ createClient: () => ({ from: () => ({ select: () => ({ order: async () => ({ data: [] }) }) }) }) }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: null }) }));
vi.mock('@/components/app-direction', () => ({ useDirection: () => 'ltr' }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('../numbers/use-whatsapp-numbers', () => ({ useWhatsAppNumbers: () => ({ numbers: [] }), numberLabel: () => 'number' }));

import type { RoutingConditions, RoutingRule } from '@/lib/inbox/routing-contract';
import { type Drawn, elements, text } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { RoutingRulesCard } from './routing-rules-card';
import { RuleConditionsFields, useRuleConditions } from './rule-conditions';

const stored = (conditions: RoutingConditions): RoutingRule => ({
  id: 'r1', name: 'Hot ones', position: 0, enabled: true, conditions, assign_to: { mode: 'member', user_id: 'u1' }, reassign_after_minutes: null, created_at: '', updated_at: '',
});
const ON = { routing_v2_available: true, lead_condition_available: true, lead_assessment_on: true };
const sent = () => h.authFetch.mock.calls.filter(([, init]) => init?.method === 'PUT' || init?.method === 'POST').map(([, init]) => JSON.parse(init.body));
type Component = (props: Record<string, unknown>) => unknown;
/** Runs one of the components that was drawn, with its props. */
const run = (drawn: Drawn[], name: string) => {
  const found = drawn.find((e) => e.name === name)!;
  return mount(() => (found.type as Component)(found.props));
};

async function open(conditions: RoutingConditions | null, answer: object) {
  h.authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.body) return new Response(JSON.stringify({ rule: { ...stored({}), ...JSON.parse(init.body as string) } }));
    if (url === '/api/account/members') return new Response(JSON.stringify({ members: [{ user_id: 'u1', full_name: 'Asha', email: null, role: 'agent' }] }));
    if (url === '/api/teams') return new Response(JSON.stringify({ teams: [] }));
    return new Response(JSON.stringify({ rules: conditions ? [stored(conditions)] : [], ...answer }));
  });
  const card = mount(() => RoutingRulesCard({ canEdit: true }));
  await card.settle();
  return { card, drawn: () => elements(card.result()) };
}
async function dialog(conditions: RoutingConditions | null, answer: object) {
  const { card, drawn } = await open(conditions, answer);
  if (conditions) (drawn().find((e) => e.name === 'SettingsMoreMenu')!.props.actions as { label: string; onSelect: () => void }[]).find((a) => a.label === 'edit')!.onSelect();
  else {
    const action = elements(drawn().find((e) => e.name === 'SettingsGroup')!.props.action);
    (action.find((e) => e.name === 'Button')!.props.onClick as () => void)();
  }
  card.rerender();
  const sheet = run(drawn(), 'RuleDialog');
  const parts = () => elements(sheet.result());
  const fields = () => elements(run(parts(), 'RuleConditionsFields').result());
  const act = (work: () => void) => { work(); sheet.rerender(); };
  return {
    fields,
    summary: () => text(parts().find((e) => e.props.role === 'status')!.props.children),
    choice: () => fields().find((e) => e.name === 'SegmentedControl' && e.props['aria-label'] === 'cond.lead'),
    button: (label: string) => fields().find((e) => e.name === 'Button' && (e.props['aria-label'] === label || text(e.props.children).trim() === label)),
    tick: () => act(() => (parts().find((e) => e.name === 'Checkbox')!.props.onCheckedChange as (on: boolean) => void)(true)),
    act,
    async save() { (parts().filter((e) => e.name === 'Button').at(-1)!.props.onClick as () => void)(); await sheet.settle(); },
  };
}
const click = (e: Drawn | undefined) => (e!.props.onClick as () => void)();
const words = (drawn: Drawn[]) => drawn.filter((e) => e.name === 'p').map((e) => text(e.props.children)).join(' | ');

beforeEach(() => { h.authFetch.mockReset(); });

describe('the lead temperature of a routing rule', () => {
  it.each([['on', ON], ['off', {}]])('is still there after the rule is saved, switch %s', async (_name, answer) => {
    const conditions: RoutingConditions = { keywords_any: ['price'], lead_temperature: 'warm' };
    const sheet = await dialog(conditions, answer);
    await sheet.save();
    expect(sent()).toHaveLength(1);
    expect(sent()[0].conditions).toEqual(conditions);
  });

  it('is still there after the rule is switched off in the list, and the list never calls it "any chat"', async () => {
    const { drawn } = await open({ lead_temperature: 'hot' }, {});
    expect(words(drawn())).toContain('sumNewChats · sumLead.hot');
    expect(words(drawn())).not.toContain('whoAll');
    (drawn().find((e) => e.name === 'Switch')!.props.onCheckedChange as (on: boolean) => void)(false);
    expect(sent()[0]).toMatchObject({ enabled: false, conditions: { lead_temperature: 'hot' } });
  });

  it.each([['on', ON], ['off', {}]])('is sent as null when a rule has none: new, edited and switched off in the list, switch %s', async (_name, answer) => {
    const created = await dialog(null, answer);
    created.act(() => click(created.button('cond.hours')));
    created.tick();
    await created.save();
    await (await dialog({ keywords_any: ['price'] }, answer)).save();
    const { drawn } = await open({ keywords_any: ['price'] }, answer);
    (drawn().find((e) => e.name === 'Switch')!.props.onCheckedChange as (on: boolean) => void)(false);
    expect(sent().map((body) => body.conditions)).toEqual([
      { within_working_hours: true, lead_temperature: null }, { keywords_any: ['price'], lead_temperature: null }, { keywords_any: ['price'], lead_temperature: null },
    ]);
  });

  it('is sent as null when it is taken off a stored rule', async () => {
    const sheet = await dialog({ lead_temperature: 'hot' }, ON);
    sheet.act(() => click(sheet.button('removeCondition')));
    await sheet.save();
    expect(sent()[0].conditions).toEqual({ lead_temperature: null });
  });

  it('is shown as set but cannot be changed or removed while the switch is off', async () => {
    const sheet = await dialog({ lead_temperature: 'cold' }, {});
    expect(words(sheet.fields())).toContain('cold');
    expect(words(sheet.fields())).toContain('leadUnavailable');
    expect(sheet.choice()).toBeUndefined();
    expect(sheet.button('removeCondition')).toBeUndefined();
    expect(sheet.summary()).toContain('sumLead.cold');
  });

  it('is not offered for a new rule while the switch is off', async () => {
    const sheet = await dialog(null, { routing_v2_available: true });
    expect(sheet.button('cond.hours')).toBeDefined();
    expect(sheet.button('cond.lead')).toBeUndefined();
  });

  it('can be added, changed and removed while it is on', async () => {
    const sheet = await dialog(null, ON);
    sheet.act(() => click(sheet.button('cond.lead')));
    expect(sheet.choice()!.props).toMatchObject({ value: 'hot' });
    expect((sheet.choice()!.props.options as { value: string }[]).map((o) => o.value)).toEqual(['hot', 'warm', 'cold']);
    sheet.act(() => (sheet.choice()!.props.onValueChange as (v: string) => void)('warm'));
    sheet.tick();
    await sheet.save();
    expect(sent()[0].conditions).toEqual({ lead_temperature: 'warm' });
    sheet.act(() => click(sheet.button('removeCondition')));
    expect(sheet.summary()).toContain('whoAll');
  });

  it('says so, with a way there, when no chat gets a score now', async () => {
    const off = await dialog({ lead_temperature: 'hot' }, { ...ON, lead_assessment_on: false });
    expect(words(off.fields())).toContain('leadScoringOff');
    expect(off.fields().some((e) => e.props.href === '/settings?tab=ai')).toBe(true);
    expect(words((await dialog({ lead_temperature: 'hot' }, ON)).fields())).not.toContain('leadScoringOff');
  });

  it('is not offered to the inbox rules, which share these fields', () => {
    const page = mount(() => RuleConditionsFields({ editor: useRuleConditions(undefined, 2, false), tags: [], numbers: [], customFields: [], fieldsAvailable: true }));
    expect(elements(page.result()).some((e) => text(e.props.children).trim() === 'cond.lead')).toBe(false);
  });
});
