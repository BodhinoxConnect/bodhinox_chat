// v3.2-b: a custom role whose "Publish automations" was taken away. The server refuses every save that leaves the rule on.
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ may: false, sent: [] as { is_active: boolean }[] }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', async (original) => ({ ...(await original<object>()), useTranslations: () => (key: string) => key }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: () => {}, push: () => {} }) }));
vi.mock('@/hooks/use-feature', () => ({ useFeature: () => h.may }));
vi.mock('@/hooks/use-isolate-overlay', () => ({ useIsolateOverlay: () => {} }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: 'UTC' }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: async (_url: string, init: { body: string }) => { h.sent.push(JSON.parse(init.body)); return Response.json({}); } }));

import { elements, find, labelled } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { AutomationBuilder } from './automation-builder';

const open = (is_active: boolean) => {
  const initial = { id: 'x', name: 'Hello', description: '', trigger_type: 'new_message_received' as const, trigger_config: {}, is_active, steps: [] };
  const page = mount(() => AutomationBuilder({ initial, channel: 'whatsapp' } as Parameters<typeof AutomationBuilder>[0]));
  const drawn = () => elements(page.result());
  const live = () => find(drawn(), 'Switch', labelled('activeAria'))!.props;
  return {
    live, note: () => find(drawn(), 'p', (p) => p.children === 'liveLocked') !== undefined,
    turn: async (on: boolean) => { (live().onCheckedChange as (v: boolean) => void)(on); await page.settle(); },
    save: async () => { await (find(drawn(), 'Button', (p) => Array.isArray(p.children) && p.children.includes('save'))!.props.onClick as () => Promise<void>)(); await page.settle(); },
  };
};
beforeEach(() => { h.may = false; h.sent = []; });

it('a live rule can be turned off and back on before saving, and says that it cannot be saved while on', async () => {
  const page = open(true);
  expect([page.live().disabled, page.note()]).toEqual([false, true]);
  await page.turn(false);
  expect([page.live().disabled, page.note()]).toEqual([false, false]);
  await page.turn(true);
  expect(page.note()).toBe(true);
  await page.turn(false);
  await page.save();
  expect(h.sent).toMatchObject([{ is_active: false }]);
  // Saved as off: turning it on is going live again.
  expect(page.live().disabled).toBe(true);
});

it('a rule that is off cannot go live; with the feature nothing is held back', () => {
  expect(open(false).live().disabled).toBe(true);
  h.may = true;
  expect(open(false).live().disabled).toBe(false);
  expect(open(true).note()).toBe(false);
});
