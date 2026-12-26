// v2.3-d: the backup SMS of the built-in order messages: load, save, remove, refusals, and who may change it.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn(), error: vi.fn(), view: null as unknown, put: null as null | { status: number; body: unknown } }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', async (original) => {
  const t = Object.assign((key: string) => key, { has: () => true });
  return { ...(await original<typeof import('next-intl')>()), useTranslations: () => t };
});
vi.mock('sonner', () => ({ toast: { error: h.error, success: vi.fn() } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));

import en from '../../../../messages/en.json';
import type { FallbackForm, FallbackRuleFormProps } from '@/components/sms/fallback-rule';
import { ORDER_FOLLOWUP_KINDS, orderFallbackFields } from '@/lib/commerce/order-followup';
import { elements, find } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { OrderBackups, OrderBackupsCard } from './order-backups';

const RULE = { steps: [{ channel: 'sms', template_id: 't1', values: { Name: { type: 'field', value: 'customer_name' } } }], on_marketing_limit: false };
const FORM = { templateId: 't2', values: { Name: { type: 'field', value: 'link' } }, onMarketingLimit: false, optOutInText: false } as FallbackForm;
const view = (dispatched: unknown = { rule: RULE }, enabled = true) => ({ enabled, messages: ORDER_FOLLOWUP_KINDS.map((kind) => (
  { kind, marketing: kind === 'repeat_purchase', fields: orderFallbackFields(kind), fallback: kind === 'dispatched' ? dispatched : null })) });

async function card(canEdit = true) {
  const page = mount(() => OrderBackupsCard({ canEdit }));
  await page.settle();
  const drawn = () => elements(page.result());
  return { page, drawn, rows: () => drawn().filter((e) => e.name === 'GroupedListRow').map((e) => e.props),
    open: async (kind: string) => { (find(drawn(), 'GroupedListRow', (p) => p.title === kind)!.props.onClick as () => void)(); await page.settle(); },
    form: () => find(drawn(), 'FallbackRuleForm')?.props as unknown as FallbackRuleFormProps,
    save: () => find(drawn(), 'Button')?.props as { disabled: boolean; onClick: () => void } | undefined };
}
const sent = () => h.fetch.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  h.fetch.mockReset(); h.error.mockReset(); h.view = view(); h.put = null;
  h.fetch.mockImplementation(async (_url: string, init?: RequestInit) => (init?.method === 'PUT' && h.put ? Response.json(h.put.body, { status: h.put.status })
    : h.view === 'down' ? Response.json({}, { status: 500 }) : Response.json({ fallbacks: h.view })));
  vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

it('lists every order message with its state, and opens one with what may fill it', async () => {
  const { rows, open, form } = await card();
  expect(rows().map((r) => [r.title, r.trailing])).toEqual(ORDER_FOLLOWUP_KINDS.map((kind) => [kind, kind === 'dispatched' ? 'on' : 'off']));
  await open('dispatched');
  expect(form()).toMatchObject({ value: { templateId: 't1' }, marketing: false, kinds: ['static', 'stop_link', 'field'], disabled: false });
  expect(form().fields!.map((f) => [f.value, f.label])).toEqual([['customer_name', 'fields.customer_name'], ['product_name', 'productName'], ['order_number', 'fields.order_number'], ['link', 'tracking_url']]);
  await open('digital_delivery');
  expect(form().fields!.at(-1)).toEqual({ value: 'link', label: 'digital_delivery' });
  await open('repeat_purchase');
  expect(form().marketing).toBe(true);
});
it('has a name for every message and value', () => {
  for (const kind of ORDER_FOLLOWUP_KINDS) expect(en.Commerce.orders.timeline.messageKinds).toHaveProperty(kind);
  expect(en.Integrations.commerceRules.fields).toMatchObject({ customer_name: expect.any(String), order_number: expect.any(String) });
});
it('saves the message that is open and closes it, and removes a rule with null', async () => {
  const { page, open, form, save } = await card();
  await open('dispatched');
  expect(save()!.disabled).toBe(true);
  form().onChange(FORM); await page.settle();
  save()!.onClick(); await page.settle();
  expect(sent()[0]).toEqual({ kind: 'dispatched', fallback: { rule: { steps: [{ channel: 'sms', template_id: 't2', values: FORM.values }], on_marketing_limit: false } } });
  expect(form()).toBeUndefined();
  await open('dispatched');
  form().onChange(null); await page.settle();
  save()!.onClick(); await page.settle();
  expect(sent()[1]).toEqual({ kind: 'dispatched', fallback: null });
});
it('shows what is missing or refused in the form and stays open; any other failure is a message', async () => {
  const { page, open, form, save } = await card();
  await open('delivered');
  form().onChange({ ...FORM, templateId: '' }); await page.settle();
  save()!.onClick(); await page.settle();
  expect(sent()).toHaveLength(0);
  expect(form().refusal).toEqual({ code: 'smsNeedsTemplate', field: 'template_id' });
  form().onChange(FORM); await page.settle();
  expect(form().refusal).toBeNull();
  h.put = { status: 409, body: { error: 'x', code: 'sms_not_connected', field: null } };
  save()!.onClick(); await page.settle();
  expect(form().refusal).toEqual({ code: 'sms_not_connected', field: null });
  expect(h.error).not.toHaveBeenCalled();
  h.put = { status: 500, body: {} };
  save()!.onClick(); await page.settle();
  expect(h.error).toHaveBeenCalledWith('saveFailed');
  expect(form().value).toEqual(FORM);
});
it('lets agents read only', async () => {
  const { open, form, save } = await card(false);
  await open('dispatched');
  expect(form().disabled).toBe(true);
  expect(save()).toBeUndefined();
});
it('offers to try again when it did not load, and shows nothing while the switch is off', async () => {
  h.view = 'down';
  const { page, drawn } = await card();
  h.view = view();
  (find(drawn(), 'LoadFailedCard')!.props.onRetry as () => void)(); await page.settle();
  expect(find(drawn(), 'LoadFailedCard')).toBeUndefined();
  h.view = view(null, false);
  expect((await card()).page.result()).toBeNull();
  vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_ENABLED', '');
  expect(OrderBackups({ canEdit: true })).toBeNull();
});
