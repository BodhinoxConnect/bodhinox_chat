// v2.3-d: the shared backup SMS form: what it sends, what it offers, where a refusal shows, and that nothing is drawn while its switch is off.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Props = Record<string, unknown> & { options?: { value: string; disabled?: boolean }[] };
const h = vi.hoisted(() => ({
  templates: null as unknown, admin: true, rights: { channels: true, readTemplates: true }, plan: true,
  switches: [] as Props[], selects: [] as Props[], checks: [] as Props[], inputs: [] as Props[],
}));
vi.mock('@/components/broadcasts/sms/sms-steps', async (original) => ({
  ...(await original<object>()), useSmsTemplates: () => ({ templates: h.templates, retry: vi.fn() }),
  useCustomFields: (wanted: boolean) => (wanted ? [{ id: 'cf1', field_name: 'City' }] : null),
}));
vi.mock('@/components/settings/sms/sms-client', async (original) => ({ ...(await original<object>()), useSmsRights: () => h.rights }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => h.admin }));
vi.mock('@/lib/billing/client', () => ({ usePlan: () => null, planAllows: () => h.plan, useLowestPlanWith: () => null }));
vi.mock('@/components/ui/switch', () => ({ Switch: (p: Props) => { h.switches.push(p); return null; } }));
vi.mock('@/components/ui/option-select', () => ({ OptionSelect: (p: Props) => { h.selects.push(p); return <button id={p.id as string} />; } }));
vi.mock('@/components/ui/checkbox', () => ({ Checkbox: (p: Props) => { h.checks.push(p); return null; } }));
vi.mock('@/components/ui/input', () => ({ Input: (p: Props) => { h.inputs.push(p); return <input id={p.id as string} aria-describedby={p['aria-describedby'] as string} />; } }));

import en from '../../../messages/en.json';
import type { SavedFallback } from '@/lib/fallback/flag';
import {
  fallbackBody, fallbackMax, fallbackProblem, fallbackRefusalOf, FallbackRuleForm, focusRefused, startFallbackValues, toFallbackForm, type FallbackForm, type FallbackRuleFormProps,
} from './fallback-rule';

const words = en.Sms.backup, rules = en.Validation.flows;
const promo = { id: 't1', name: 'Offer', body: 'Hi {#alphanumeric#}. Stop: {#url#}', variables: [{ name: 'Name', tag: 'alphanumeric' }, { name: 'Stop', tag: 'url' }],
  category: 'promotional', sender_header: '600123', url_host: 'app.test', tested_at: '2026-12-01', archived_at: null, is_code: false } as const;
const service = { ...promo, id: 't2', name: 'Order', category: 'service_implicit' } as const;
const form = (over: Partial<FallbackForm> = {}): FallbackForm => ({
  templateId: 't1', values: { Name: { type: 'field', value: 'name' }, Stop: { type: 'stop_link' } }, onMarketingLimit: false, max: '1000', optOutInText: false, ...over });
const onChange = vi.fn();
const draw = (props: Partial<FallbackRuleFormProps> = {}) => {
  h.switches = []; h.selects = []; h.checks = []; h.inputs = [];
  const node: ReactNode = <FallbackRuleForm value={form()} onChange={onChange} marketing kinds={['static', 'stop_link', 'field', 'custom_field']} withMax
    fields={[{ value: 'name', label: 'Contact name', tag: 'alphanumeric' }, { value: 'email', label: 'Contact email', tag: 'email' }]} {...props} />;
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="Asia/Kolkata" messages={en} onError={(error) => { throw error; }}>{node}</NextIntlClientProvider>)
    .replaceAll('&#x27;', "'").replaceAll('&quot;', '"');
};
const values = (p: Props) => p.options!.map((o) => o.value);

beforeEach(() => {
  onChange.mockReset();
  h.templates = [promo, service]; h.admin = true; h.rights = { channels: true, readTemplates: true }; h.plan = true;
  vi.unstubAllEnvs(); vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_ENABLED', 'true');
});

describe('what is saved', () => {
  it('goes to the server and comes back the same, an own number and a confirmation included', () => {
    const body: SavedFallback = { rule: { steps: [{ channel: 'sms' as const, template_id: 't1', values: { Name: { type: 'custom_field' as const, value: 'cf1' } } }], on_marketing_limit: true }, max: 250, optOutInText: true };
    expect(fallbackBody(toFallbackForm(body))).toEqual(body);
    // A store rule and an order message have no number, and their routes refuse one.
    const rule = { rule: body.rule };
    expect(fallbackBody(toFallbackForm(rule))).toEqual(rule);
    expect(toFallbackForm(null)).toBeNull();
    // v2.3-e: an email part stays as it is while its switch is off, also without an SMS. Its fields: fallback-email.test.tsx.
    const email = { channel: 'email' as const, subject: 'S', text: 'T', values: {} };
    for (const steps of [[body.rule.steps[0], email], [email]] as SavedFallback['rule']['steps'][]) {
      const form = toFallbackForm({ rule: { steps, on_marketing_limit: false } });
      expect(fallbackBody(form)).toEqual({ rule: { steps, on_marketing_limit: false } });
      expect(fallbackProblem(form)).toBeNull();
    }
  });
  it('is nothing until a template is chosen, and a confirmation goes only without the stop link', () => {
    expect(fallbackBody(null)).toBeUndefined();
    expect(fallbackBody(form({ templateId: '' }))).toBeUndefined();
    expect(fallbackBody(form({ optOutInText: true }))).not.toHaveProperty('optOutInText');
  });
  it('takes a whole number from 1 to 100,000', () => {
    for (const [max, n] of [['1', 1], [' 1000 ', 1000], ['100000', 100_000], ['0', null], ['100001', null], ['1.5', null], ['1e3', null], ['', null]] as const) expect(fallbackMax(form({ max }))).toBe(n);
  });
  it('finds what is missing before the parent is sent', () => {
    expect(fallbackProblem(null)).toBeNull();
    expect(fallbackProblem(form())).toBeNull();
    expect(fallbackProblem(form({ templateId: '' }))).toEqual({ code: 'smsNeedsTemplate', field: 'template_id' });
    expect(fallbackProblem(form({ values: { Name: { type: 'static', value: ' ' } } }))).toEqual({ code: 'smsNeedsValue', field: 'values.Name' });
    expect(fallbackProblem(form({ max: '0' }))?.field).toBe('max');
    expect(fallbackProblem(form({ max: undefined }))).toBeNull();
  });
  it('starts a template with the values that still fit, and our stop link only in a promotional one made for it', () => {
    expect(startFallbackValues(promo as never, { Name: { type: 'field', value: 'name' }, Gone: { type: 'static', value: 'x' } }, 'app.test')).toEqual(form().values);
    expect(startFallbackValues(promo as never, { Name: { type: 'stop_link' } }, 'other.test')).toEqual({ Name: { type: 'static', value: '' }, Stop: { type: 'static', value: '' } });
    expect(startFallbackValues(service as never, {}, 'app.test').Stop).toEqual({ type: 'static', value: '' });
  });
});

describe('the form', () => {
  it('draws nothing while the switch is off, not even for a saved rule', () => {
    vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_ENABLED', '');
    expect(draw()).toBe('');
  });
  it('is one switch until it is on, and then asks a campaign for a number, starting at 1,000', () => {
    expect(draw({ value: null })).toContain(words.title);
    expect(h.selects).toHaveLength(0);
    (h.switches[0].onCheckedChange as (on: boolean) => void)(true);
    expect(onChange).toHaveBeenLastCalledWith({ templateId: '', values: {}, onMarketingLimit: false, max: '1000', optOutInText: false });
    draw({ value: null, withMax: false });
    (h.switches[0].onCheckedChange as (on: boolean) => void)(true);
    expect(onChange.mock.lastCall![0]).not.toHaveProperty('max');
    draw();
    (h.switches[0].onCheckedChange as (on: boolean) => void)(false);
    expect(onChange).toHaveBeenLastCalledWith(null);
  });
  it('cannot be switched on without SMS in the plan, but a rule can be taken out', () => {
    h.plan = false;
    draw({ value: null }); expect(h.switches[0].disabled).toBe(true);
    draw(); expect(h.switches[0].disabled).toBeFalsy();
  });
  it('offers what the parent allows and what fits the variable', () => {
    draw();
    expect(values(h.selects[0])).toEqual(['t1']);
    expect(values(h.selects[1])).toEqual(['static', 'field:name', 'custom_field:cf1']);
    expect(values(h.selects[2])).toEqual(['static', 'stop_link', 'custom_field:cf1']);
    (h.selects[1].onValueChange as (v: string) => void)('custom_field:cf1');
    expect(onChange.mock.lastCall![0].values).toEqual({ Name: { type: 'custom_field', value: 'cf1' }, Stop: { type: 'stop_link' } });
    // A flow: typed texts and the stop link only, so a plain variable is one text box; its own box takes {{...}}.
    const renderText = vi.fn(() => null);
    draw({ marketing: false, kinds: ['static', 'stop_link'], withMax: false, renderText, value: form({ values: { Name: { type: 'static', value: '{{vars.name}}' }, Stop: { type: 'stop_link' } } }) });
    expect(values(h.selects[0])).toEqual(['t1', 't2']);
    expect(h.selects.map((s) => s.value)).toEqual(['t1', 'stop_link']);
    expect(renderText).toHaveBeenCalledWith({ id: expect.any(String), label: 'Name', value: '{{vars.name}}', onChange: expect.any(Function) });
  });
  it('shows the tick for the marketing limit only for a marketing message, unticked, with what it means', () => {
    expect(draw()).toContain(words.marketingLimitHint);
    expect(h.checks[0].checked).toBe(false);
    (h.checks[0].onCheckedChange as (on: boolean) => void)(true);
    expect(onChange.mock.lastCall![0].onMarketingLimit).toBe(true);
    expect(draw({ marketing: false })).not.toContain(words.marketingLimit);
  });
  it('asks a promotional text without a stop link for an admin', () => {
    const value = form({ values: { Name: { type: 'field', value: 'name' }, Stop: { type: 'static', value: 'https://app.test/x' } } });
    expect(draw({ value })).toContain(en.Campaigns.sms.stopInText);
    expect(draw({ value, confirmStop: false })).not.toContain(en.Campaigns.sms.stopInText);
    h.admin = false;
    expect(draw({ value })).toContain(words.stopAskAdmin);
    expect(draw()).not.toContain(words.stopAskAdmin);
  });
  it('says what is wrong with a value, a number and a template before anything is sent', () => {
    const value = form({ templateId: 't2', max: '0', values: { Name: { type: 'static', value: '{{vars.x}}' }, Stop: { type: 'field', value: 'email' } } });
    const html = draw({ value });
    expect(html).toContain(rules.smsNotPromotional);
    expect(html).toContain('The value for "Name" does not fit this template.');
    expect(html).toContain(words.valueGone);
    expect(html).toContain('Enter a whole number from 1 to 100,000.');
    expect(draw({ value: form({ templateId: 'gone' }) })).toContain(words.templateGone);
  });
  it('shows the person of the preview, and the name of a value without one', () => {
    expect(draw({ sampleOf: (v) => (v.type === 'field' ? 'Asha' : '') })).toContain('Hi Asha. Stop: [Stop link]');
    expect(draw()).toContain('Hi [Contact name]. Stop: [Stop link]');
  });
});

describe('no dead form', () => {
  const link = 'href="/settings?tab=sms"';
  it('says that no template is tested, with the way to the settings for who may change them', () => {
    h.templates = [{ ...promo, tested_at: null }];
    const html = draw({ marketing: false });
    expect(html).toContain(en.Campaigns.sms.untestedTitle);
    expect(html).toContain(link);
    expect(h.selects).toHaveLength(0);
    h.templates = [];
    expect(draw()).toContain(en.Campaigns.sms.noTemplateTitle);
    h.rights.channels = false;
    expect(draw()).not.toContain(link);
    h.templates = [service];
    expect(draw()).toContain(words.noPromoTitle);
    h.rights.readTemplates = false;
    expect(draw()).toContain(words.noAccess);
  });
});

describe('a refusal', () => {
  const refused = (code: string, field: string | null, value = form()) => draw({ value, refusal: { code, field } });
  /** The words of the message that belongs to the control with this part in its id. */
  const at = (html: string, part: string) => new RegExp(`id="[^"]*-${part}-error" role="alert"[^>]*>([^<]*)`).exec(html)?.[1];
  it('shows at its field and marks it', () => {
    expect(at(refused('smsTemplateArchived', 'template_id'), 'template')).toBe(rules.smsTemplateArchived);
    expect(h.selects[0].invalid).toBe(true);
    expect(h.selects[0]['aria-describedby']).toContain('-template-error');
    expect(at(refused('invalid_rule', 'max'), 'max')).toBe('Enter a whole number from 1 to 100,000.');
    expect(h.inputs.at(-1)!['aria-invalid']).toBe(true);
    expect(at(refused('smsStopLinkHost', 'values.Stop'), 'value-1')).toContain('The stop link in "Stop"');
    expect(at(refused('smsNeedsValue', 'values.Name', form({ values: { Name: { type: 'static', value: '' }, Stop: { type: 'stop_link' } } })), 'value-0-text')).toBe('Enter a value for "Name".');
    expect(at(refused('sms_opt_out_missing', 'values', form({ values: { Name: { type: 'static', value: 'a' }, Stop: { type: 'static', value: '' } } })), 'stop')).toBe(en.Campaigns.sms.errors.sms_opt_out_missing);
  });
  it('has words for every code and shows one without a field, or whose field is not drawn, above the fields', () => {
    for (const code of ['fallback_off', 'invalid_rule', 'sms_not_connected', 'smsNotPromotional', 'smsTemplateMissing', 'smsTemplateCode', 'smsTemplateUntested'])
      expect(refused(code, null)).toMatch(/data-backup-error="true" role="alert" tabindex="-1"[^>]*>[^<]{20,}/);
    expect(refused('smsNeedsValue', 'values.Gone')).toContain('data-backup-error');
    h.templates = [];
    expect(refused('smsNeedsTemplate', 'template_id', form({ templateId: '' }))).toMatch(/data-backup-error[^>]*>Choose an SMS template\./);
  });
  it('is read from an error with a field only; others stay with the parent', () => {
    expect(fallbackRefusalOf(Object.assign(new Error('x'), { code: 'smsNeedsValue', field: 'values.Name' }))).toEqual({ code: 'smsNeedsValue', field: 'values.Name' });
    expect(fallbackRefusalOf({ code: 'fallback_off', field: null })).toEqual({ code: 'fallback_off', field: null });
    expect(fallbackRefusalOf(Object.assign(new Error('x'), { code: 'plan_limit', field: undefined }))).toBeNull();
    expect(fallbackRefusalOf(new Error('x'))).toBeNull();
    expect(fallbackRefusalOf(null)).toBeNull();
  });
  it('moves the cursor to the control of its field, else to the message', () => {
    const control = { focus: vi.fn() }, message = { focus: vi.fn() };
    const box = (backupField: string, inside: unknown) => ({ dataset: { backupField }, querySelector: () => inside, focus: vi.fn() });
    const alone = box('values', null);
    const root = { querySelectorAll: () => [box('max', { focus: vi.fn() }), box('values.Name', control), alone], querySelector: () => message } as never;
    focusRefused(root, 'values.Name'); expect(control.focus).toHaveBeenCalledOnce();
    focusRefused(root, 'values'); expect(alone.focus).toHaveBeenCalledOnce();
    focusRefused(root, null); expect(message.focus).toHaveBeenCalledOnce();
    expect(() => focusRefused(null, 'max')).not.toThrow();
  });
});
