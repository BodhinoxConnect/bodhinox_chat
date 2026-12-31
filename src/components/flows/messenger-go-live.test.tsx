// v2.3-g: Set live on a Messenger flow shows Meta's advice before the first one, once, and never on the other channels.
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ editor: {} as Record<string, unknown>, fetch: vi.fn() }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('./flow-editor-state', async (original) => ({ ...(await original<object>()), useFlowEditor: () => h.editor }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('@/hooks/use-feature', () => ({ useFeature: () => true }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatDate: () => '' }) }));
vi.mock('./forms/use-pickers', () => ({ useTagNames: () => new Map() }));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));

import { AutomatedNoticeDialog } from '@/components/messenger/automated-notice';
import { mount } from '@/test/hook-runner';
import type { BuilderState } from './flow-editor-state';
import { VersionBar } from './version-bar';

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const all = (node: ReactNode): El[] => (Array.isArray(node) ? node.flatMap(all) : isValidElement(node) ? [node as El, ...all((node as El).props.children)] : []);
const publish = vi.fn(async () => false);
const setState = vi.fn();
let flows: { id: string; status: string }[];
let published: { id: string; version: number } | null;

const open = async (channelScope: string) => {
  h.editor = { flow: { id: 'f1' }, state: { status: 'draft', nodes: [], entry_node_id: null }, dirty: false, canActivate: true, issues: [], channelScope, setState, publish, revealNextIssue: () => false };
  const view = mount(() => VersionBar({}));
  await view.settle();
  const notice = () => all(view.result()).find((el) => el.type === AutomatedNoticeDialog) as ReactElement<Parameters<typeof AutomatedNoticeDialog>[0]> | undefined;
  const setLive = async () => {
    (all(view.result()).find((el) => 'data-ready' in el.props)!.props.onClick as () => void)();
    await view.settle();
  };
  return { view, notice, setLive };
};

vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {}, location: { reload: () => {} } });
beforeEach(() => {
  vi.clearAllMocks();
  flows = [{ id: 'f1', status: 'draft' }, { id: 'f2', status: 'draft' }];
  published = null;
  h.fetch.mockImplementation(async (url: string) => new Response(JSON.stringify(url.startsWith('/api/flows?') ? { flows } : { versions: [], published_version: published })));
});

it('holds the first flow back, and goes live without the text when the admin says so', async () => {
  const { view, notice, setLive } = await open('messenger');
  await setLive();
  expect(publish).not.toHaveBeenCalled();
  notice()!.props.onSkip();
  await view.settle();
  expect(notice()).toBeUndefined();
  expect(publish).toHaveBeenCalledTimes(1);
});

it('adds the text as the first message and asks no second time', async () => {
  const { view, notice, setLive } = await open('messenger');
  await setLive();
  notice()!.props.onAdd('I am a bot');
  await view.settle();
  expect(publish).not.toHaveBeenCalled();
  const next = (setState.mock.calls[0][0] as (s: BuilderState) => BuilderState)({ nodes: [], entry_node_id: null } as unknown as BuilderState);
  expect(next.nodes[0].config.text).toBe('I am a bot');
  await setLive();
  expect(publish).toHaveBeenCalledTimes(1);
});

it('closing it sends nothing live and asks again next time', async () => {
  const { view, notice, setLive } = await open('messenger');
  await setLive();
  notice()!.props.onOpenChange(false);
  await view.settle();
  expect(publish).not.toHaveBeenCalled();
  await setLive();
  expect(notice()).toBeDefined();
});

it('says nothing when another Messenger flow is live, when this one was live before, and on other channels', async () => {
  flows = [{ id: 'f2', status: 'active' }];
  await (await open('messenger')).setLive();
  flows = [];
  published = { id: 'v1', version: 1 };
  await (await open('messenger')).setLive();
  published = null;
  for (const scope of ['whatsapp', 'instagram', 'webchat']) await (await open(scope)).setLive();
  expect(publish).toHaveBeenCalledTimes(5);
});
