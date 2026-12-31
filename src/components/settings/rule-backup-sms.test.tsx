// v2.3-d: the backup SMS in the WooCommerce and Shopify rule editors: a save about something else keeps the stored one, and refusals go to the form.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn(), error: vi.fn(), admin: true, rules: [] as Record<string, unknown>[], answer: null as null | { status: number; body: unknown }, templates: [] as unknown[] }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', async (original) => {
  const t = Object.assign((key: string) => key, { has: () => true });
  return { ...(await original<typeof import('next-intl')>()), useTranslations: () => t, useLocale: () => 'en' };
});
const params = new URLSearchParams();
vi.mock('next/navigation', () => ({ useSearchParams: () => params, useRouter: () => ({}) }));
vi.mock('sonner', () => ({ toast: { error: h.error, success: vi.fn(), warning: vi.fn() } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ canEditSettings: h.admin }) }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatWith: () => '' }) }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('./numbers/use-whatsapp-numbers', () => ({ useWhatsAppNumbers: () => ({ numbers: [] }), numberLabel: () => '' }));
vi.mock('@/lib/data/client', () => ({ createClient: () => ({ from: () => {
  const query: Record<string, unknown> = { then: (done: (v: unknown) => void) => Promise.resolve({ data: h.templates }).then(done) };
  for (const name of ['select', 'eq', 'order']) query[name] = () => query;
  return query;
} }) }));

import type { FallbackForm, FallbackRuleFormProps } from '@/components/sms/fallback-rule';
import type { CommerceEventName } from '@/lib/commerce/event-rules';
import { elements, find, text } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { CommerceRulesEditor } from './commerce-rules-editor';
import { ShopifyCard } from './shopify-card';

const SAVED = { rule: { steps: [{ channel: 'sms', template_id: 't1', values: { Name: { type: 'field', value: 'customer_name' } } }], on_marketing_limit: false } };
const FORM = { templateId: 't2', values: { Name: { type: 'field', value: 'customer_name' } }, onMarketingLimit: true, optOutInText: true } as FallbackForm;
const EVENTS: CommerceEventName[] = ['order_paid'], FIELDS = ['customer_name', 'total'];
const rule = (over: Record<string, unknown> = {}) => ({ event: 'order_paid', enabled: true, template_name: 'paid', template_language: 'en', whatsapp_config_id: null, delay_minutes: 0, variable_map: {}, sms_template_id: null, fallback: SAVED, ...over });
type Shown = ReturnType<typeof mount<unknown>>;
type Editor = { page: Shown; form: () => FallbackRuleFormProps | undefined; delay: (minutes: string) => void; template: (name: string) => void; save: () => Promise<void>; url: string };

const formOf = (page: Shown) => find(elements(page.result()), 'FallbackRuleForm')?.props as unknown as FallbackRuleFormProps | undefined;
const click = async (page: Shown, label: string) => {
  const button = elements(page.result()).find((e) => typeof e.props.onClick === 'function' && text(e.props.children as never).includes(label))!;
  (button.props.onClick as () => void)(); await page.settle();
};
const change = (page: Shown, idPart: string, value: string) => (elements(page.result()).find((e) => String(e.props.id ?? '').endsWith(idPart) && typeof e.props.onChange === 'function')!.props.onChange as (e: unknown) => void)({ target: { value } });
/** The WhatsApp template choice: the first menu. */
const pick = (page: Shown, value: string) => (elements(page.result()).find((e) => typeof e.props.onValueChange === 'function' && e.props['aria-label'] === undefined && 'value' in e.props)!.props.onValueChange as (v: string) => void)(value);

async function woo(): Promise<Editor> {
  const page = mount<unknown>(() => CommerceRulesEditor({ title: 'x', source: 'woocommerce', events: EVENTS, fields: FIELDS }));
  await page.settle();
  (find(elements(page.result()), 'GroupedListRow', (p) => typeof p.onClick === 'function')!.props.onClick as () => void)(); await page.settle();
  return { page, form: () => formOf(page), delay: (v) => change(page, '-delay', v), template: (name) => pick(page, `${name}|en`), save: () => click(page, 'save'), url: '/api/integrations/commerce-rules' };
}
async function shopify(): Promise<Editor> {
  const card = mount<unknown>(() => ShopifyCard());
  await card.settle();
  const editor = () => find(elements(card.result()), 'RuleEditor', (p) => (p.initial as { event: string }).event === 'order_paid')!;
  const page = mount<unknown>(() => (editor().type as (p: unknown) => unknown)(editor().props));
  await page.settle();
  const saveButton = () => (find(elements(page.result()), 'SettingsGroup')!.props.action as { props: { onClick: () => Promise<void> } }).props.onClick;
  return { page, form: () => formOf(page), delay: (v) => change(page, '-delay', v), template: (name) => pick(page, `${name}::en`),
    save: async () => { await saveButton()(); await card.settle(); page.rerender(); await page.settle(); }, url: '/api/integrations/shopify/rules' };
}

beforeEach(() => {
  h.fetch.mockReset(); h.error.mockReset(); h.admin = true; h.answer = null; h.rules = [rule()];
  h.templates = [['paid', 'UTILITY'], ['sale', 'MARKETING']].map(([name, category]) => ({ id: name, name, language: 'en', category, body_text: 'Hi', waba_id: null, variable_count: 0 }));
  h.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') return h.answer ? Response.json(h.answer.body, { status: h.answer.status }) : Response.json({ rule: h.rules[0] ?? rule() });
    if (url === '/api/integrations/shopify') return Response.json({ configured: true, store: { shop_domain: 'a.test', scopes: '', installed_at: '', uninstalled_at: null, marketing_opt_in_only: false }, rules: h.rules, templates: h.templates, fields: FIELDS });
    return Response.json({ rules: h.rules });
  });
  vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());
const sent = () => h.fetch.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url, init]) => ({ url, body: JSON.parse(init.body) as Record<string, unknown> }));

describe.each([['WooCommerce', woo], ['Shopify', shopify]] as const)('a %s rule', (_name, open) => {
  it('keeps its stored backup when something else is saved: it is left out of the request', async () => {
    const editor = await open();
    expect(editor.form()!.value).toMatchObject({ templateId: 't1' });
    editor.delay('5'); await editor.page.settle();
    await editor.save();
    expect(sent()).toHaveLength(1);
    expect(sent()[0].url).toBe(editor.url);
    expect(sent()[0].body).not.toHaveProperty('fallback');
  });
  it('sends a changed one, and null for one that was switched off', async () => {
    const editor = await open();
    editor.form()!.onChange(FORM); await editor.page.settle();
    await editor.save();
    expect(sent()[0].body.fallback).toEqual({ rule: { steps: [{ channel: 'sms', template_id: 't2', values: FORM.values }], on_marketing_limit: true }, optOutInText: true });
    const again = await open();
    again.form()!.onChange(null); await again.page.settle();
    await again.save();
    expect(sent()[1].body.fallback).toBeNull();
  });
  it('has the stored one checked again when the rule gets a marketing template', async () => {
    const editor = await open();
    expect(editor.form()!.marketing).toBe(false);
    editor.template('sale'); await editor.page.settle();
    expect(editor.form()!.marketing).toBe(true);
    await editor.save();
    expect(sent()[0].body.fallback).toEqual(SAVED);
  });
  it('asks for what is missing first, and shows a refusal in the form until it is changed', async () => {
    const editor = await open();
    editor.form()!.onChange({ ...FORM, templateId: '' }); await editor.page.settle();
    await editor.save();
    expect(sent()).toHaveLength(0);
    expect(editor.form()!.refusal).toEqual({ code: 'smsNeedsTemplate', field: 'template_id' });
    editor.form()!.onChange(FORM); await editor.page.settle();
    expect(editor.form()!.refusal).toBeNull();
    h.answer = { status: 400, body: { error: 'Check the backup SMS', code: 'smsTemplateUntested', field: 'template_id' } };
    await editor.save();
    expect(editor.form()!.refusal).toEqual({ code: 'smsTemplateUntested', field: 'template_id' });
    expect(h.error).not.toHaveBeenCalled();
    h.answer = { status: 400, body: { error: 'number_invalid', code: 'number_invalid' } };
    await editor.save();
    expect(h.error).toHaveBeenCalledOnce();
  });
  it('offers its own fields, is read only for others, and has no backup when it goes by SMS', async () => {
    const editor = await open();
    expect(editor.form()).toMatchObject({ kinds: ['static', 'stop_link', 'field'], fields: FIELDS.map((f) => ({ value: f, label: `fields.${f}` })), disabled: false });
    h.admin = false;
    expect((await open()).form()!.disabled).toBe(true);
    h.admin = true; h.rules = [rule({ sms_template_id: 's1', fallback: null })];
    const bySms = await open();
    expect(bySms.form()).toBeUndefined();
    await bySms.save();
    expect(sent()[0].body).not.toHaveProperty('fallback');
  });
  it('says nothing about the backup while the switch is off', async () => {
    vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_ENABLED', '');
    const editor = await open();
    editor.template('sale'); await editor.page.settle();
    await editor.save();
    expect(sent()[0].body).not.toHaveProperty('fallback');
  });
});
