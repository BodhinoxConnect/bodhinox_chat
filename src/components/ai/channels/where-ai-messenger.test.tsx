// v2.3-g: Facebook Pages in "Where the AI answers": nothing while the server switch is off, the workspace switch and one
// row per Page, and Meta's advice before the AI answers on Messenger for the first time.
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import en from '../../../../messages/en.json';
import type { AiChannelsView } from '@/lib/ai/agent-accounts-view';

const h = vi.hoisted(() => ({ fetch: vi.fn(), error: vi.fn(), own: false }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
// The running component gets the English texts without a provider; the static renders use the real one.
vi.mock('next-intl', async (original) => {
  const real = await original<typeof import('next-intl')>();
  return { ...real, useTranslations: (ns: never) => (h.own ? (real.createTranslator as (o: object) => unknown)({ locale: 'en', messages: en, namespace: ns }) : real.useTranslations(ns)) };
});
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: h.error } }));

import { AutomatedNoticeDialog } from '@/components/messenger/automated-notice';
import { khagaNeeds } from '@/components/ai/alive/khaga-needs';
import { AgentCard } from '@/components/ai/agents/agent-card';
import { mount } from '@/test/hook-runner';
import { noticeMarker, startsOnMessenger } from './messenger-notice';
import { AiChannelsSection } from '@/components/settings/ai-sections';
import { WhereAiAnswers, WhereAiAnswersList } from './where-ai-answers';

const T = en.AiStudio.where;
const page = (id: string, over: object = {}) => ({ id, channel: 'messenger' as const, name: `Page ${id}`, detail: null, connection: 'connected' as const, needs_page: false, ...over });
const view = (over: Partial<AiChannelsView> = {}): AiChannelsView => ({
  can_edit: true, ai_active: true, configured: true, plan_ai: true, instagram_available: true,
  channel_on: { whatsapp: true, instagram: true }, messenger: { available: true, on: true },
  agents: [
    { id: 'a1', name: 'Assistant', enabled: true, is_default: true, channels: ['whatsapp', 'messenger'] },
    { id: 'a2', name: 'Sales', enabled: true, is_default: false, channels: ['whatsapp'] },
  ],
  accounts: [page('p1'), page('p2')], bindings: [{ agent_id: 'a1', account_id: 'p1', enabled: true }], ...over,
});
const render = (node: ReactNode) => {
  h.own = false;
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={en} onError={(error) => { throw error; }}>{node}</NextIntlClientProvider>).replaceAll('&#x27;', "'");
};
const list = (over: Partial<AiChannelsView> = {}, agentId?: string) => render(<WhereAiAnswersList view={view(over)} agentId={agentId} onSave={() => {}} onMessenger={agentId ? undefined : () => {}} />);
const switchOf = (html: string, name: string) => html.match(new RegExp(`<[^>]*role="switch"[^>]*aria-label="${name}"[^>]*>|<[^>]*aria-label="${name}"[^>]*role="switch"[^>]*>`))?.[0] ?? '';

describe('the list', () => {
  it('shows nothing of Messenger while the server switch is off', () => {
    const html = list({ messenger: undefined, accounts: [] });
    expect(html).not.toContain('Messenger');
    expect(html).toContain(T.defaultNote);
  });

  it('has the workspace switch, and a Page without an agent is off', () => {
    const html = list();
    expect(switchOf(html, T.messenger.switch)).toContain('aria-checked="true"');
    expect(switchOf(html, 'AI answers on Page p1')).toContain('aria-checked="true"');
    expect(switchOf(html, 'AI answers on Page p2')).toContain('aria-checked="false"');
    expect(html).toContain('AI answers here with Assistant');
    expect(html).toContain(T.messenger.note);
  });

  it('says which new accounts are answered by default, so that a new Page is not meant', () => {
    expect(list()).toContain(T.messenger.defaultNote);
    expect(list()).not.toContain(T.defaultNote);
    expect(list({}, 'a1')).toContain(T.messenger.agentDefaultNote);
  });

  it('names Facebook Pages in the sentence above the list only while they are in it', async () => {
    h.own = true;
    const running = mount(() => AiChannelsSection({ onOpenSetup: () => {} }));
    const shown = () => all(running.result());
    const text = () => shown().find((el) => el.type === 'p')!.props.children;
    const tell = async (value: AiChannelsView) => { (shown().find((el) => el.type === WhereAiAnswers)!.props.onChange as (v: AiChannelsView) => void)(value); await running.settle(); };
    await tell(view({ messenger: undefined }));
    expect(text()).toBe(T.intro);
    await tell(view());
    expect(text()).toBe(T.messenger.intro);
  });

  it('says why a chosen Page stays silent: the workspace switch or the plan', () => {
    expect(list({ messenger: { available: true, on: false } })).toContain(T.state.messengerOff);
    const plan = list({ messenger: { available: false, on: false } });
    expect(plan).toContain(T.state.messengerPlan);
    expect(switchOf(plan, T.messenger.switch)).toMatch(/disabled/);
    expect(switchOf(plan, 'AI answers on Page p1')).toMatch(/disabled/);
    // On but no longer in the plan: it can still be turned off.
    expect(switchOf(list({ messenger: { available: false, on: true } }), T.messenger.switch)).not.toMatch(/disabled=""|aria-disabled="true"/);
  });

  it('offers to connect a Page when there is none', () => {
    const html = list({ accounts: [] });
    expect(html).toContain(T.messenger.none);
    expect(html).toContain('href="/settings?tab=messenger"');
  });

  it('leaves the workspace switch out of the agent editor and points to it', () => {
    const html = list({ messenger: { available: true, on: false } }, 'a1');
    expect(switchOf(html, T.messenger.switch)).toBe('');
    expect(html).toContain(T.state.messengerOffAgent);
    expect(html).toContain(T.state.agentOff);
  });
});

it('counts an agent\'s Pages on its card, never the bare channel', () => {
  const agent = { id: 'a1', name: 'Assistant', role: 'general', instructions: '', tone: null, channels: ['whatsapp', 'messenger'], enabled: true, stats: null } as never;
  const card = (value: AiChannelsView | null) => render(<AgentCard agent={agent} order={0} view={value} mood="idle" testing={false} hours="" switchDisabled={false} onToggle={() => {}} />);
  expect(card(view())).toContain('agent-count-messenger');
  expect(card(null)).not.toContain('agent-count-messenger');
  expect(card(view({ messenger: undefined }))).not.toContain('agent-count-messenger');
});

it('asks to reconnect a Page only when the plan has Messenger', () => {
  const accounts = [page('p1', { connection: 'attention' })];
  expect(khagaNeeds(view({ accounts }), []).map((need) => need.kind)).toEqual(['reconnect']);
  expect(khagaNeeds(view({ accounts, messenger: { available: false, on: true } }), [])).toEqual([]);
});

describe('when the AI starts on Messenger', () => {
  it('is the moment both the switch is on and a Page has its first agent', () => {
    const off = { messenger: { available: true, on: false } };
    expect(startsOnMessenger(view(off), { on: true })).toEqual(['a1']);
    expect(startsOnMessenger(view({ ...off, bindings: [] }), { on: true })).toEqual([]);
    expect(startsOnMessenger(view({ bindings: [] }), { agentId: 'a2' })).toEqual(['a2']);
    expect(startsOnMessenger(view(), { agentId: 'a2' })).toEqual([]);
    expect(startsOnMessenger(view({ ...off, bindings: [] }), { agentId: 'a2' })).toEqual([]);
  });

  it('knows its line again in any language, whichever side the text is on', () => {
    expect(noticeMarker((text) => `Start with: ${text}`)).toBe('Start with:');
    expect(noticeMarker((text) => `${text}で始めてください`)).toBe('で始めてください');
  });
});

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const all = (node: ReactNode): El[] => (Array.isArray(node) ? node.flatMap(all) : isValidElement(node) ? [node as El, ...all((node as El).props.children)] : []);

describe('the advice', () => {
  let instructions: string | null;
  let patchStatus: number;
  const added = vi.fn();
  const calls = () => h.fetch.mock.calls.filter(([, init]) => init?.method).map(([url, init]) => [url, JSON.parse(init.body)]);
  const open = async (start: AiChannelsView) => {
    h.own = true;
    h.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/ai/agents') return Response.json({ agents: [{ id: 'a1', name: 'Assistant', instructions }, { id: 'a2', name: 'Sales', instructions: null }] });
      if (url.startsWith('/api/ai/agents/')) return Response.json({ error: 'Too long' }, { status: patchStatus });
      return Response.json({ view: init?.method ? view() : start });
    });
    const running = mount(() => WhereAiAnswers({ onNoticeAdded: added }));
    await running.settle();
    const find = <P,>(type: unknown) => all(running.result()).find((el) => el.type === type) as ReactElement<P> | undefined;
    return { running, rows: () => find<Parameters<typeof WhereAiAnswersList>[0]>(WhereAiAnswersList)!.props, notice: () => find<Parameters<typeof AutomatedNoticeDialog>[0]>(AutomatedNoticeDialog)?.props };
  };
  const off = view({ messenger: { available: true, on: false } });

  beforeEach(() => { vi.clearAllMocks(); instructions = 'Be kind.'; patchStatus = 200; });

  it('adds the admin\'s text to the instructions first, then turns the AI on', async () => {
    const { running, rows, notice } = await open(off);
    void rows().onMessenger!(true);
    await running.settle();
    expect(calls()).toEqual([]);
    expect(notice()!.hint).toContain('Assistant');
    notice()!.onAdd('I am a bot.');
    await running.settle();
    const line = T.messenger.instruction.replace('{text}', 'I am a bot.');
    expect(calls()).toEqual([['/api/ai/agents/a1', { instructions: `Be kind.\n\n${line}` }], ['/api/ai/channels', { messenger_ai: true }]]);
    expect(added).toHaveBeenCalledWith(line);
    expect(notice()).toBeUndefined();
  });

  it('turns nothing on when the text could not be saved or the dialog is closed', async () => {
    patchStatus = 400;
    const { running, rows, notice } = await open(off);
    void rows().onMessenger!(true);
    await running.settle();
    notice()!.onAdd('I am a bot.');
    await running.settle();
    expect(h.error).toHaveBeenCalledWith('Too long');
    expect(notice()).toBeDefined();
    notice()!.onOpenChange(false);
    await running.settle();
    expect(calls().map(([url]) => url)).toEqual(['/api/ai/agents/a1']);
  });

  it('can be passed over, and is not shown again once the line is there', async () => {
    const first = await open(view({ bindings: [] }));
    void first.rows().onSave(page('p1'), 'a1');
    await first.running.settle();
    first.notice()!.onSkip();
    await first.running.settle();
    expect(calls()).toEqual([['/api/ai/channels', { channel: 'messenger', account_id: 'p1', agent_id: 'a1' }]]);
    instructions = T.messenger.instruction.replace('{text}', 'Changed by hand');
    const again = await open(off);
    void again.rows().onMessenger!(true);
    await again.running.settle();
    expect(again.notice()).toBeUndefined();
    expect(calls().at(-1)).toEqual(['/api/ai/channels', { messenger_ai: true }]);
  });

  it('does not come up when turning off, or for another channel', async () => {
    const { running, rows, notice } = await open(view());
    void rows().onMessenger!(false);
    await running.settle();
    void rows().onSave({ ...page('w1'), channel: 'whatsapp' }, 'a1');
    await running.settle();
    expect(notice()).toBeUndefined();
    expect(calls()).toEqual([['/api/ai/channels', { messenger_ai: false }], ['/api/ai/channels', { channel: 'whatsapp', account_id: 'w1', agent_id: 'a1' }]]);
  });
});
