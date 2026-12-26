// ca2-e: saving which fields an AI agent listens for: the version goes with it, and a list somebody else saved is never overwritten unseen.
// There is no DOM here: the form is called as a function with its own small state, and its real handlers are used.
import type { ReactElement, ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ state: [] as unknown[], at: 0, authFetch: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const at = h.at++;
    if (!(at in h.state)) h.state[at] = initial;
    return [h.state[at], (next: unknown) => { h.state[at] = typeof next === 'function' ? (next as (old: unknown) => unknown)(h.state[at]) : next; }];
  },
}));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));

import type { CaptureSettingsPage } from '@/lib/voice/captures';
import { CaptureSettingsForm } from './capture-settings';

type Props = Record<string, unknown> & { children?: ReactNode };
const page = (fields: string[], version: string, auto_write = false): CaptureSettingsPage => ({
  capture: { fields, auto_write }, can_edit: true, version,
  options: (['name', 'city'] as const).map((field) => ({ field, label: null, type: 'text' as const })),
});
function form(): Props[] {
  h.at = 0;
  const found: Props[] = [];
  const walk = (node: ReactNode): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object' || !('props' in node)) return;
    const { props } = node as ReactElement<Props>;
    found.push(props);
    walk(props.children);
  };
  walk(CaptureSettingsForm({ agentId: 'a', initial: page(['city'], 'v1') }));
  return found;
}
const option = (field: string) => form().find((props) => props['data-capture-option'] === field)!;
const toggle = (field: string, on: boolean) => (option(field).onCheckedChange as (on: boolean) => void)(on);
const saveButton = () => form().find((props) => 'data-capture-save' in props)!;
const loader = () => form().find((props) => 'onLoad' in props) as { onLoad: () => Promise<boolean> } | undefined;
const answer = (status: number, body: unknown = {}) => h.authFetch.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
const sent = () => JSON.parse(h.authFetch.mock.calls.at(-1)![1].body);
async function save() {
  const calls = h.authFetch.mock.calls.length;
  (form().find((props) => 'data-capture-settings' in props)!.onSubmit as (e: object) => void)({ preventDefault: () => {} });
  await vi.waitFor(() => expect(h.authFetch.mock.calls.length).toBeGreaterThan(calls));
  await vi.waitFor(() => expect(option('city').disabled).toBe(false));
}

beforeEach(() => {
  h.state = [];
  vi.resetAllMocks();
});

it('sends the whole choice with the version it was made from, and the next save with the new one', async () => {
  toggle('name', true);
  answer(200, page(['city', 'name'], 'v2'));
  await save();
  expect(h.authFetch.mock.calls[0]).toEqual(['/api/voice/agents/a/capture', expect.objectContaining({ method: 'PUT' })]);
  expect(sent()).toEqual({ fields: ['city', 'name'], auto_write: false, version: 'v1' });
  expect(h.success).toHaveBeenCalledWith('saved');
  expect(saveButton().disabled).toBe(true);
  toggle('city', false);
  answer(200, page(['name'], 'v3'));
  await save();
  expect(sent()).toEqual({ fields: ['name'], auto_write: false, version: 'v2' });
});

it('when somebody else saved, keeps the choices until the stored ones are loaded', async () => {
  toggle('name', true);
  expect(loader()).toBeUndefined();
  for (let i = 0; i < 2; i++) {
    answer(409, { code: 'changed_elsewhere' });
    await save();
    expect(sent()).toMatchObject({ fields: ['city', 'name'], version: 'v1' });
    expect(option('name').checked).toBe(true);
  }
  expect(h.error).not.toHaveBeenCalled();
  answer(500);
  expect(await loader()!.onLoad()).toBe(false);
  expect(h.error).toHaveBeenCalledWith('loadFailed');
  expect(option('name').checked).toBe(true);
  answer(200, page([], 'v2', true));
  expect(await loader()!.onLoad()).toBe(true);
  expect(['name', 'city'].map((field) => option(field).checked)).toEqual([false, false]);
  expect(form().find((props) => 'data-capture-auto' in props)!.checked).toBe(true);
  expect(loader()).toBeUndefined();
  expect(saveButton().disabled).toBe(true);
});

it('rescues a save whose reply was lost: the next one is refused, and loading shows what was stored', async () => {
  toggle('name', true);
  h.authFetch.mockRejectedValueOnce(new Error('offline'));
  await save();
  expect(h.error).toHaveBeenCalledWith('saveFailed');
  answer(409, { code: 'changed_elsewhere' });
  await save();
  answer(200, page(['city', 'name'], 'v2'));
  await loader()!.onLoad();
  expect(option('name').checked).toBe(true);
  expect(saveButton().disabled).toBe(true);
});
