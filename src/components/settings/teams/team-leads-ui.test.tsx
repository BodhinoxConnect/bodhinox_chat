// v3.2-b: naming the leads of a team, and the third choice of who sees which chats. Both only while the server offers them.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ answers: {} as Record<string, unknown>, sent: [] as { url: string; body: Record<string, unknown> }[] }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', async (original) => {
  const actual = await original<typeof import('next-intl')>();
  const messages = (await import('@app-messages')).default as Record<string, unknown>;
  return { ...actual, useTranslations: (namespace: string) => actual.createTranslator({ locale: 'en', messages, namespace } as never) };
});
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('@/lib/auth/client', () => ({ authFetch: async (url: string, init?: { body?: string }) => {
  if (init?.body) h.sent.push({ url, body: JSON.parse(init.body) });
  return Response.json(h.answers[url]);
} }));

import { elements, find, labelled, text, type Drawn } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { DEFAULT_INBOX_BEHAVIOUR } from '@/types';
import { VisibilityCard } from '../inbox/visibility-card';
import { TeamsCard } from './teams-card';

const TEAM = { id: 't1', name: 'Support', member_ids: ['asha', 'ravi', 'vic'], lead_ids: ['asha'] };
const person = (user_id: string, full_name: string, role: string) => ({ user_id, full_name, email: null, role });

beforeEach(() => {
  h.sent = [];
  h.answers = { '/api/account/members': { members: [person('asha', 'Asha', 'agent'), person('ravi', 'Ravi', 'agent'), person('vic', 'Vic', 'viewer'), person('zoe', 'Zoe', 'agent')] } };
});

describe('team leads', () => {
  const open = async (available: boolean) => {
    h.answers['/api/teams'] = { teams: [TEAM], team_leads_available: available };
    h.answers['/api/teams/t1'] = { team: TEAM };
    const card = mount(() => TeamsCard({ canEdit: true }));
    await card.settle();
    const drawn = elements(card.result());
    (find(drawn, 'button', labelled('Edit Support'))!.props.onClick as () => void)();
    await card.settle();
    const dialog = find(elements(card.result()), 'TeamDialog')!;
    const sheet = mount(() => (dialog.type as (p: unknown) => unknown)(dialog.props));
    const now = () => elements(sheet.result());
    const change = async (box: Drawn, on: boolean) => { (box.props.onCheckedChange as (v: boolean) => void)(on); await sheet.settle(); };
    const save = async () => { await (now().filter((e) => e.name === 'Button').at(-1)!.props.onClick as () => Promise<void>)(); return h.sent.at(-1)!; };
    /** The box that puts a member in the team: the first one of the row. */
    const member = (name: string) => find(elements(now().find((e) => e.name === 'label' && text(e.props.children) === name)!.props.children), 'Checkbox')!;
    const lead = (name: string) => find(now(), 'Checkbox', labelled(`${name} leads this team`));
    return { drawn, now, change, save, member, lead, settle: () => sheet.settle() };
  };

  it('names the leads, offers the mark to agents in the team only, and saves the change', async () => {
    const page = await open(true);
    expect(page.drawn.some((e) => text(e.props.children) === 'Asha (lead), Ravi, Vic')).toBe(true);
    expect(page.lead('Asha')!.props.checked).toBe(true);
    expect(page.lead('Ravi')!.props.checked).toBe(false);
    expect([page.lead('Vic'), page.lead('Zoe')]).toEqual([undefined, undefined]);
    await page.change(page.lead('Asha')!, false);
    await page.change(page.lead('Ravi')!, true);
    expect(await page.save()).toEqual({ url: '/api/teams/t1', body: { name: 'Support', member_ids: TEAM.member_ids, lead_ids: ['ravi'] } });
  });

  it('leaves the leads out when only the name changed, so a mark someone else set meanwhile stays', async () => {
    const page = await open(true);
    (find(page.now(), 'Input')!.props.onChange as (e: unknown) => void)({ target: { value: 'Care' } });
    await page.settle();
    expect((await page.save()).body).toEqual({ name: 'Care', member_ids: TEAM.member_ids });
    await page.change(page.lead('Ravi')!, true);
    await page.change(page.lead('Ravi')!, false);
    expect((await page.save()).body).not.toHaveProperty('lead_ids');
  });

  it('takes the mark away with the membership, also when the member comes back', async () => {
    const page = await open(true);
    await page.change(page.member('Asha'), false);
    expect(page.lead('Asha')).toBeUndefined();
    expect((await page.save()).body).toMatchObject({ member_ids: ['ravi', 'vic'], lead_ids: [] });
    await page.change(page.member('Asha'), true);
    expect(page.lead('Asha')!.props.checked).toBe(false);
  });

  it('shows and sends nothing about leads while the server does not offer them', async () => {
    const page = await open(false);
    expect(page.drawn.some((e) => text(e.props.children) === 'Asha, Ravi, Vic')).toBe(true);
    expect(page.lead('Asha')).toBeUndefined();
    expect(page.now().some((e) => /lead/i.test(text(e.props.children)))).toBe(false);
    expect((await page.save()).body).toEqual({ name: 'Support', member_ids: TEAM.member_ids });
  });
});

describe('what agents can see', () => {
  const choices = async (available: boolean, agent_visibility: string) => {
    h.answers['/api/inbox/settings'] = { settings: { ...DEFAULT_INBOX_BEHAVIOUR, timezone: 'UTC', working_hours: {}, agent_visibility }, team_leads_available: available };
    const card = mount(() => VisibilityCard({ canEdit: true }));
    await card.settle();
    const drawn = elements(card.result());
    return { drawn, values: drawn.filter((e) => e.name === 'RadioGroupItem').map((e) => e.props.value) };
  };

  it('offers the third choice only when the server does, and keeps a saved one visible', async () => {
    expect((await choices(false, 'all')).values).toEqual(['all', 'assigned_or_team']);
    expect((await choices(false, 'assigned')).values).toEqual(['all', 'assigned_or_team', 'assigned']);
    const { drawn, values } = await choices(true, 'all');
    expect(values).toEqual(['all', 'assigned_or_team', 'assigned']);
    (find(drawn, 'RadioGroup')!.props.onValueChange as (v: string) => void)('assigned');
    await vi.waitFor(() => expect(h.sent.at(-1)?.body.agent_visibility).toBe('assigned'));
  });
});
