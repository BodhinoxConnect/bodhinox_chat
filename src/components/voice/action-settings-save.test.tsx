// ca2-b: saving what an AI agent may do, when the reply is lost, the role changed or the settings cannot be read again.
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

import type { ActionSettingsPage } from '@/lib/voice/actions/settings';
import { ActionSettingsForm } from './action-settings';

type Props = Record<string, unknown> & { children?: ReactNode };
const page = (actions: ActionSettingsPage['actions'], can_edit = true, version = 'v1'): ActionSettingsPage => ({
  actions, can_edit, version,
  options: (['add_tag', 'hand_off'] as const).map((name) => ({ name, area: name === 'add_tag' ? 'contacts' : 'chats', write: true, available: true, can_turn_on: can_edit })),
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
  walk(ActionSettingsForm({ agentId: 'a', initial: page([]) }));
  return found;
}
const saveButton = () => form().find((props) => 'data-action-save' in props);
const option = (name: string) => form().find((props) => props['data-action-option'] === name)!;
const toggle = (name: string, on: boolean) => (option(name).onCheckedChange as (on: boolean) => void)(on);
const loader = () => form().find((props) => 'onLoad' in props) as { busy: boolean; onLoad: () => Promise<boolean> } | undefined;
const submit = () => (form().find((props) => 'data-action-settings' in props)!.onSubmit as (e: object) => void)({ preventDefault: () => {} });
async function save() {
  submit();
  await vi.waitFor(() => expect(h.success.mock.calls.length + h.error.mock.calls.length).toBe(1));
}
const answer = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  h.state = [];
  vi.resetAllMocks();
});

it('sends the choices and shows what the server stored', async () => {
  h.authFetch.mockResolvedValueOnce(answer(200, page(['add_tag'], true, 'v2')));
  expect(saveButton()!.disabled).toBe(true);
  toggle('add_tag', true);
  expect(saveButton()!.disabled).toBe(false);
  await save();
  expect(h.authFetch).toHaveBeenCalledTimes(1);
  expect(h.authFetch.mock.calls[0]).toEqual(['/api/voice/agents/a/actions', expect.objectContaining({ method: 'PUT', body: '{"actions":["add_tag"],"version":"v1"}' })]);
  expect(h.success).toHaveBeenCalledWith('saved');
  expect(saveButton()!.disabled).toBe(true);
  // The next save is of what this one stored.
  h.success.mockClear();
  h.authFetch.mockResolvedValueOnce(answer(200, page([], true, 'v3')));
  toggle('add_tag', false);
  await save();
  expect(h.authFetch.mock.calls[1][1]).toMatchObject({ body: '{"actions":[],"version":"v2"}' });
});

it('says saved when only the reply was lost, and can switch it off again', async () => {
  h.authFetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(answer(200, page(['add_tag'])));
  toggle('add_tag', true);
  await save();
  expect(h.success).toHaveBeenCalledWith('saved');
  expect(saveButton()!.disabled).toBe(true);
  toggle('add_tag', false);
  expect(saveButton()!.disabled).toBe(false);
});

it('keeps the unsaved choices when the server did not save them', async () => {
  h.authFetch.mockResolvedValueOnce(answer(500)).mockResolvedValueOnce(answer(200, page(['hand_off'])));
  toggle('add_tag', true);
  await save();
  expect(h.error).toHaveBeenCalledWith('saveFailed');
  expect(option('add_tag').checked).toBe(true);
  expect(saveButton()!.disabled).toBe(false);
});

it('never overwrites a list somebody else saved: a second press still sends the version it was made from', async () => {
  for (const at of [0, 2]) {
    h.authFetch.mockResolvedValueOnce(answer(409, { code: 'changed_elsewhere' })).mockResolvedValueOnce(answer(200, page(['hand_off'], true, 'v2')));
    if (!at) toggle('add_tag', true);
    submit();
    await vi.waitFor(() => expect(h.authFetch).toHaveBeenCalledTimes(at + 2));
    await vi.waitFor(() => expect(loader()?.busy).toBe(false));
    expect(h.authFetch.mock.calls[at][1]).toMatchObject({ body: '{"actions":["add_tag"],"version":"v1"}' });
    expect(option('add_tag').checked).toBe(true);
  }
  expect(h.error).not.toHaveBeenCalled();
  // The stored list comes only with the button; a failed read changes nothing.
  h.authFetch.mockResolvedValueOnce(answer(500));
  expect(await loader()!.onLoad()).toBe(false);
  expect(h.error).toHaveBeenCalledWith('loadFailed');
  expect(option('add_tag').checked).toBe(true);
  h.authFetch.mockResolvedValueOnce(answer(200, page(['hand_off'], true, 'v2')));
  expect(await loader()!.onLoad()).toBe(true);
  expect(['add_tag', 'hand_off'].map((name) => option(name).checked)).toEqual([false, true]);
  expect(loader()).toBeUndefined();
  expect(saveButton()!.disabled).toBe(true);
});

it('rescues a save whose reply and second read were lost: the next save finds its own choices stored', async () => {
  h.authFetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(answer(500));
  toggle('add_tag', true);
  await save();
  h.error.mockClear();
  h.authFetch.mockResolvedValueOnce(answer(409, { code: 'changed_elsewhere' })).mockResolvedValueOnce(answer(200, page(['add_tag'], true, 'v2')));
  await save();
  expect(h.success).toHaveBeenCalledWith('saved');
  expect(loader()).toBeUndefined();
});

it('shows the stored choices, read only, when the member lost the role', async () => {
  h.authFetch.mockResolvedValueOnce(answer(403)).mockResolvedValueOnce(answer(200, page(['hand_off'], false)));
  toggle('add_tag', true);
  await save();
  expect(h.error).toHaveBeenCalledWith('notAllowed');
  expect(['add_tag', 'hand_off'].map((name) => [option(name).checked, option(name).disabled])).toEqual([[false, true], [true, true]]);
  expect(saveButton()).toBeUndefined();
});

it('keeps Save possible when the settings cannot be read again, also back at the first choice', async () => {
  h.authFetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(answer(500));
  toggle('add_tag', true);
  await save();
  expect(h.error).toHaveBeenCalledWith('saveFailed');
  expect(saveButton()!.disabled).toBe(false);
  // The server may have stored it: switching it off must still be possible to save.
  toggle('add_tag', false);
  expect(saveButton()!.disabled).toBe(false);
  h.error.mockClear();
  h.authFetch.mockResolvedValueOnce(answer(200, page([])));
  await save();
  expect(h.authFetch.mock.calls[2][1]).toMatchObject({ method: 'PUT', body: '{"actions":[],"version":"v1"}' });
  expect(saveButton()!.disabled).toBe(true);
});
