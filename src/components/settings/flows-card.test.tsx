// Settings > Website chat and Messenger > Flows: the same card asks for, makes and opens the flows of its own channel.
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn(), push: vi.fn(), error: vi.fn() }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: h.push }) }));
vi.mock('sonner', () => ({ toast: { error: h.error } }));
vi.mock('next-intl', () => ({ useTranslations: (ns: string) => (key: string) => `${ns}.${key}` }));
vi.mock('@/components/flows/triggers/trigger-form', () => ({ triggerTitleKey: (type: string, scope: string) => `${type}:${scope}` }));

import { mount } from '@/test/hook-runner';
import { ChannelFlowsCard } from './flows-card';

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const all = (node: ReactNode): El[] => (Array.isArray(node) ? node.flatMap(all)
  : isValidElement(node) ? [node as El, ...['children', 'action', 'title'].flatMap((prop) => all((node as El).props[prop] as ReactNode))] : []);
const flow = (over: object) => ({ id: 'f1', name: 'Hello', status: 'active', trigger_type: 'keyword', trigger_config: null, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  h.fetch.mockImplementation(async (_url: string, init?: RequestInit) => new Response(JSON.stringify(init?.method === 'POST' ? { flow: { id: 'new' } } : { flows: [flow({}), flow({ id: 'f2', status: 'archived' })] })));
});

describe.each(['webchat', 'messenger'] as const)('%s', (channel) => {
  const open = async (canCreate = true) => {
    const view = mount(() => ChannelFlowsCard({ channel, canCreate }));
    await view.settle();
    const byId = (id: string) => all(view.result()).find((el) => el.props['data-testid'] === id || el.props.id === id);
    return { view, byId };
  };

  it('lists the channel\'s flows without the archived ones, and opens its own editor', async () => {
    const { view } = await open();
    expect(h.fetch).toHaveBeenCalledWith(`/api/flows?channel=${channel}`, expect.anything());
    const rows = all(view.result()).filter((el) => el.props.chevron);
    expect(rows).toHaveLength(1);
    expect(rows[0].props.subtitle).toBe(`Flows.builder.keyword:${channel}`);
    (rows[0].props.onClick as () => void)();
    expect(h.push).toHaveBeenCalledWith(`/flows/${channel}/f1`);
  });

  it('makes a flow of the channel', async () => {
    const { view, byId } = await open();
    (byId(`${channel}-new-flow`)!.props.onClick as () => void)();
    await view.settle();
    (byId(`${channel}-new-flow-name`)!.props.onChange as (e: unknown) => void)({ target: { value: ' Welcome ' } });
    await view.settle();
    (all(view.result()).filter((el) => typeof el.props.onClick === 'function').at(-2)!.props.onClick as () => void)();
    await view.settle();
    const post = h.fetch.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(JSON.parse(post[1].body as string)).toEqual({ name: 'Welcome', channel_scope: channel, trigger_type: 'first_inbound_message', trigger_config: {} });
    expect(h.push).toHaveBeenCalledWith(`/flows/${channel}/new`);
  });

  it('cannot make one without the plan, and says so when the list fails', async () => {
    expect((await open(false)).byId(`${channel}-new-flow`)!.props.disabled).toBe(true);
    h.fetch.mockResolvedValue(new Response('{}', { status: 500 }));
    const { view } = await open();
    expect(all(view.result()).some((el) => el.props.message === 'Flows.webchat.loadFailed')).toBe(true);
  });
});
