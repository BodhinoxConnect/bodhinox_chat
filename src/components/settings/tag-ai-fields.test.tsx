// v3.4-b: "AI may remove this tag" in the tag window: admins only, only while the server offers it, never without a "when".
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ update: vi.fn(), can: vi.fn(), tag: {} as Record<string, unknown>, tools: false, api: vi.fn() }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key, useLocale: () => 'en' }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: { id: 'u1' }, accountId: 'a1', loading: false }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: h.can }));
vi.mock('@/components/contacts/contact-columns', async (original) => ({ ...(await original<object>()),
  useContactToolsState: () => h.tools, useContactTools: () => h.tools, askContactTools: async () => h.tools }));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<object>()), authFetch: h.api }));
vi.mock('@/lib/data/client', () => ({ createClient: () => ({ from: () => ({
  select: () => ({ order: async () => ({ data: [h.tag], error: null }) }),
  update: (patch: unknown) => ({ eq: async (_: string, id: string) => { h.update(id, patch); return { error: null }; } }),
}) }) }));

import { elements, find } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { aiRemovePatch, TagAiFields } from './tag-ai-fields';
import { TagManager } from './tag-manager';

beforeEach(() => {
  h.tools = false;
  h.api.mockReset().mockImplementation(async () => Response.json({ tags: [{ ...h.tag, contacts: 2 }] }));
  h.tag = { id: 't1', name: 'Newsletter', color: '#fff', category: null, ai_may_remove: false, ai_remove_when: null };
  h.can.mockReturnValue(true);
});

async function edit(aiRemove: boolean) {
  const page = mount(() => TagManager({ variant: 'page', aiRemove }));
  await page.settle();
  const drawn = () => elements(page.result());
  (find(drawn(), 'ManageRow')!.props.onOpen as () => void)();
  await page.settle();
  return { fields: () => find(drawn(), 'TagAiFields')?.props as unknown as Parameters<typeof TagAiFields>[0] | undefined,
    type: async (value: { on: boolean; when: string }) => { (find(drawn(), 'TagAiFields')!.props.onChange as (v: unknown) => void)(value); await page.settle(); },
    save: async () => { (find(drawn(), 'form', (p) => String(p.onSubmit).includes('saveTag'))!.props.onSubmit as (e: unknown) => void)({ preventDefault() {} }); await page.settle(); } };
}

it('is not offered while the switch is off or to a member who is not an admin, and is left out of what they save', async () => {
  const off = await edit(false);
  expect(off.fields()).toBeUndefined();
  await off.save();
  expect(h.update).toHaveBeenLastCalledWith('t1', { category: null });
  h.can.mockReturnValue(false);
  expect((await edit(true)).fields()).toBeUndefined();
  expect(h.can).toHaveBeenCalledWith('edit-settings', 'contacts');
});

it('asks for the "when" before it saves, then saves both together', async () => {
  const page = await edit(true);
  await page.type({ on: true, when: '   ' });
  await page.save();
  expect(h.update).not.toHaveBeenCalled();
  expect(page.fields()!.missing).toBe(true);
  await page.type({ on: true, when: ' They no longer want this ' });
  expect(page.fields()!.missing).toBe(false);
  await page.save();
  expect(h.update).toHaveBeenLastCalledWith('t1', { category: null, ai_may_remove: true, ai_remove_when: 'They no longer want this' });
});

it('is offered and saved with the contact tools on too, and only when it was changed', async () => {
  h.tools = true;
  h.tag = { ...h.tag, category: '', emoji: null, description: null };
  h.update.mockClear();
  const page = await edit(true);
  await page.save();
  expect(h.update).not.toHaveBeenCalled();
  const again = await edit(true);
  await again.type({ on: true, when: 'Asked to stop' });
  await again.save();
  expect(h.update).toHaveBeenCalledExactlyOnceWith('t1', { ai_may_remove: true, ai_remove_when: 'Asked to stop' });
  expect(h.api.mock.calls.every(([url]) => url === '/api/tags')).toBe(true);
});

it('keeps the "when" one line, also when several are pasted', () => {
  const onChange = vi.fn();
  const drawn = elements(TagAiFields({ value: { on: true, when: '' }, disabled: false, missing: false, onChange }));
  (find(drawn, 'Textarea')!.props.onChange as (e: unknown) => void)({ target: { value: 'Asked to stop\r\nor moved away' } });
  expect(onChange).toHaveBeenCalledWith({ on: true, when: 'Asked to stop or moved away' });
});

it('opens with what is saved, and clears it when it is unticked', async () => {
  Object.assign(h.tag, { ai_may_remove: true, ai_remove_when: 'Asked to stop' });
  const page = await edit(true);
  expect(page.fields()!.value).toEqual({ on: true, when: 'Asked to stop' });
  expect(aiRemovePatch({ on: false, when: 'Asked to stop' })).toEqual({ ai_may_remove: false, ai_remove_when: null });
});
