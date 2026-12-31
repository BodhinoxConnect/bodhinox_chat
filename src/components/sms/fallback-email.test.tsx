// v2.3-e: the email part of the backup form: how its texts keep their values, when it is open, what it says, and that nothing of it is drawn while its switch is off.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Props = Record<string, unknown>;
const h = vi.hoisted(() => ({ admin: true, sender: { sender_name: 'Asha Store', sender_address: '1 Main Road, Pune' } as unknown, switches: [] as Record<string, unknown>[], boxes: [] as Record<string, unknown>[], items: [] as Record<string, unknown>[] }));
// The sender is read once; the first state that starts empty in the part is it.
vi.mock('react', async (original) => {
  const real = await original<typeof import('react')>();
  return { ...real, useState: (first: unknown) => real.useState(first === null ? h.sender : first) };
});
vi.mock('@/components/broadcasts/sms/sms-steps', async (original) => ({ ...(await original<object>()), useSmsTemplates: () => ({ templates: [], retry: vi.fn() }),
  useCustomFields: (wanted: boolean) => (wanted ? [{ id: '6f1f3b8a-1c2d-4e5f-8a9b-0c1d2e3f4a5b', field_name: 'Home city' }] : null) }));
vi.mock('@/components/settings/sms/sms-client', async (original) => ({ ...(await original<object>()), useSmsRights: () => ({ channels: false, readTemplates: true }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => h.admin }));
vi.mock('@/lib/billing/client', () => ({ usePlan: () => null, planAllows: () => true, useLowestPlanWith: () => null }));
vi.mock('@/components/ui/switch', () => ({ Switch: (p: Props) => { h.switches.push(p); return null; } }));
vi.mock('@/components/ui/input', () => ({ Input: (p: Props) => { h.boxes.push(p); return <input id={p.id as string} />; } }));
vi.mock('@/components/ui/textarea', () => ({ Textarea: (p: Props) => { h.boxes.push(p); return <textarea id={p.id as string} />; } }));
vi.mock('@/components/ui/dropdown-menu', () => ({ DropdownMenu: ({ children }: { children: never }) => children, DropdownMenuTrigger: ({ children }: { children: never }) => children,
  DropdownMenuContent: ({ children }: { children: never }) => children, DropdownMenuItem: (p: Props) => { h.items.push(p); return null; } }));

import en from '../../../messages/en.json';
import type { FallbackEmailStep } from '@/lib/fallback/rule';
import { emailErrorBox, emailSources, emailTextProblem, emailTextShown, EMPTY_EMAIL, withEmailText } from './fallback-email';
import { fallbackBody, fallbackProblem, FallbackRuleForm, toFallbackForm, withoutEmail, type FallbackForm, type FallbackRuleFormProps } from './fallback-rule';

const words = en.Sms.backup, rules = en.Validation.flows;
const SOURCES = emailSources([{ value: 'name', label: 'Name' }], [{ id: '6f1f3b8a-1c2d', name: 'Home city', label: 'Home city' }, { id: '7f1f3b8a-1c2d', name: 'शहर', label: 'शहर' }]);
const EMAIL: FallbackEmailStep = { channel: 'email', subject: 'Hello {{name}}', text: 'Ready in {{Home_city}}.', values: { name: { type: 'field', value: 'name' }, Home_city: { type: 'custom_field', value: '6f1f3b8a-1c2d-4e5f-8a9b-0c1d2e3f4a5b' } } };
const alone = (email: FallbackEmailStep = EMAIL): FallbackForm => ({ templateId: '', values: {}, smsOff: true, email, onMarketingLimit: false, max: '1000', optOutInText: false });
const onChange = vi.fn();
const draw = (props: Partial<FallbackRuleFormProps> = {}) => {
  h.switches = []; h.boxes = []; h.items = [];
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="Asia/Kolkata" messages={en} onError={(error) => { throw error; }}>
    <FallbackRuleForm value={alone()} onChange={onChange} marketing={false} kinds={['static', 'stop_link', 'field', 'custom_field']} withMax fields={[{ value: 'name', label: 'Contact field: Name', tag: 'alphanumeric' }]} {...props} />
  </NextIntlClientProvider>).replaceAll('&#x27;', "'").replaceAll('&quot;', '"');
};
const turn = (which: number, on: boolean) => { (h.switches[which].onCheckedChange as (on: boolean) => void)(on); return onChange.mock.lastCall![0] as FallbackForm | null; };

beforeEach(() => {
  onChange.mockReset(); h.admin = true; h.sender = { sender_name: 'Asha Store', sender_address: '1 Main Road, Pune' };
  vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_ENABLED', 'true'); vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_EMAIL_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('the values of a text', () => {
  it('are named so that people can read them, each once', () => {
    expect(SOURCES.map((s) => s.name)).toEqual(['name', 'Home_city', 'field_7f1f3b8a']);
    expect(emailSources([{ value: 'city', label: 'x' }], [{ id: '6f1f3b8a-1', name: 'city', label: 'y' }]).map((s) => s.name)).toEqual(['city', 'field_6f1f3b8a']);
  });
  it('come and go with the texts that use them', () => {
    let email = withEmailText(EMPTY_EMAIL, 'subject', 'Hello {{name}}', SOURCES);
    email = withEmailText(email, 'text', 'Hi {{name}} from {{Home_city}}', SOURCES);
    expect(email.values).toEqual({ name: { type: 'field', value: 'name' }, Home_city: { type: 'custom_field', value: '6f1f3b8a-1c2d' } });
    email = withEmailText(email, 'text', 'Hi\u0007 there', SOURCES);
    expect(email).toEqual({ channel: 'email', subject: 'Hello {{name}}', text: 'Hi there', values: { name: { type: 'field', value: 'name' } } });
  });
  it('of a flow are stored as typed values under short names, and shown as they were written', () => {
    let email = withEmailText(EMPTY_EMAIL, 'subject', 'Order {{vars.order}}', null);
    email = withEmailText(email, 'text', 'Hi {{contact.name|there}}, order {{vars.order}} costs { 5 }.\n{{', null);
    expect(email).toEqual({ channel: 'email', subject: 'Order {{v1}}', text: 'Hi {{v2}}, order {{v1}} costs { 5 }.\n{{',
      values: { v1: { type: 'static', value: '{{vars.order}}' }, v2: { type: 'static', value: '{{contact.name|there}}' } } });
    expect(emailTextShown(email, 'text')).toBe('Hi {{contact.name|there}}, order {{vars.order}} costs { 5 }.\n{{');
    // A typed value of a rule that was made elsewhere keeps its name.
    const typed = withEmailText({ ...EMPTY_EMAIL, text: 'At {{v1}}', values: { v1: { type: 'static', value: 'Pune' } } }, 'subject', '{{vars.a}}', null);
    expect(typed).toMatchObject({ subject: '{{v2}}', text: 'At {{v1}}', values: { v1: { type: 'static', value: 'Pune' }, v2: { type: 'static', value: '{{vars.a}}' } } });
  });
  it('are checked before the save', () => {
    const problem = (over: Partial<FallbackEmailStep>, part: 'subject' | 'text' = 'text') => emailTextProblem({ ...EMAIL, ...over }, part);
    expect(problem({})).toBeNull();
    expect(problem({ subject: ' ' }, 'subject')).toBe('backupEmailNeedsSubject');
    expect(problem({ text: '\n' })).toBe('backupEmailNeedsText');
    expect(problem({ subject: 'x'.repeat(151) }, 'subject')).toBe('backupEmailTooLong');
    expect(problem({ text: 'x'.repeat(2000) })).toBeNull();
    expect(problem({ text: 'x'.repeat(2001) })).toBe('backupEmailTooLong');
    for (const text of ['{{other}}', 'a {{ b', '{{constructor}}']) expect(problem({ text })).toBe('backupEmailValue');
    expect(emailTextProblem(EMAIL, 'text', () => false)).toBe('backupEmailValue');
  });
});

describe('what is saved', () => {
  it('is the SMS, the email or both, and nothing with neither', () => {
    expect(fallbackBody(alone())).toEqual({ rule: { steps: [EMAIL], on_marketing_limit: false }, max: 1000 });
    expect(toFallbackForm(fallbackBody(alone()))).toEqual(alone());
    const sms = { channel: 'sms' as const, template_id: 't1', values: {} };
    const both = { rule: { steps: [sms, EMAIL] as never, on_marketing_limit: false } };
    expect(toFallbackForm(both)).not.toHaveProperty('smsOff');
    expect(fallbackBody(toFallbackForm(both))).toEqual(both);
    expect(withoutEmail(both)?.rule.steps).toEqual([sms]);
    expect(withoutEmail(fallbackBody(alone()))).toBeNull();
  });
  it('waits for a complete email, and for an SMS that is switched on', () => {
    expect(fallbackProblem(alone())).toBeNull();
    expect(fallbackProblem(alone(EMPTY_EMAIL))).toEqual({ code: 'backupEmailNeedsSubject', field: 'email.subject' });
    expect(fallbackProblem(alone({ ...EMAIL, text: '' }))).toEqual({ code: 'backupEmailNeedsText', field: 'email.text' });
    expect(fallbackProblem({ ...alone(), smsOff: undefined })).toEqual({ code: 'smsNeedsTemplate', field: 'template_id' });
  });
});

describe('the email part', () => {
  it('is not there while its switch is off: no words, no fields, and a stored email stays as it is', () => {
    vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_EMAIL_ENABLED', '');
    const html = draw({ value: { ...alone(), smsOff: undefined, max: '1000' } });
    expect(html).not.toMatch(/email/i);
    expect(h.switches).toHaveLength(1);
    expect(h.boxes).toHaveLength(0);
    // Switched off and on again, the hidden email is still there.
    expect(turn(0, false)).toMatchObject({ smsOff: true, email: EMAIL });
    expect(fallbackProblem(alone(EMPTY_EMAIL))).toBeNull();
    draw({ value: null });
    expect(turn(0, true)).toEqual({ templateId: '', values: {}, onMarketingLimit: false, max: '1000', optOutInText: false });
  });
  it('can go without an SMS, in other words then', () => {
    expect(draw({ value: null })).toContain(words.emailTitleAlone);
    expect(turn(1, true)).toEqual({ templateId: '', values: {}, onMarketingLimit: false, max: '1000', optOutInText: false, smsOff: true, email: EMPTY_EMAIL });
    expect(draw()).toContain(words.emailHintAlone);
    expect(h.switches.map((s) => s.checked)).toEqual([false, true]);
    expect(turn(1, false)).toBeNull();
    expect(turn(0, true)).toMatchObject({ templateId: '', email: EMAIL });
    expect(turn(0, true)!.smsOff).toBeUndefined();
    const both = { ...alone(), smsOff: undefined, templateId: 't1' };
    expect(draw({ value: both })).toContain(words.emailTitle);
    expect(turn(1, false)).not.toHaveProperty('email');
    expect(turn(1, false)).toMatchObject({ templateId: 't1' });
    expect(turn(0, false)).toMatchObject({ templateId: '', smsOff: true, email: EMAIL });
  });
  it('says what may go to whom, and shows the footer of a marketing email', () => {
    const service = draw(), marketing = draw({ marketing: true });
    expect(service).toContain(words.emailService);
    expect(service).not.toContain(words.unsubscribeLink + '</span>');
    expect(marketing).toContain(words.emailMarketing);
    expect(marketing).toContain('1 Main Road, Pune');
    expect(marketing).toContain(words.unsubscribeLink + '</span>');
    expect(marketing).toContain(words.marketingLimitHintAny);
    // A campaign's email is marketing also with a Utility template; Meta's marketing limit still follows the template.
    const campaign = draw({ marketing: false, emailMarketing: true });
    expect(campaign).toContain(words.emailMarketing);
    expect(campaign).not.toContain(words.emailService);
    expect(campaign).toContain(words.unsubscribeLink + '</span>');
    expect(campaign).not.toContain(words.marketingLimitHintAny);
  });
  it('offers the values of its place, counts down, and previews', () => {
    const html = draw({ sampleOf: (v) => (v.type === 'field' ? 'Asha' : '') });
    expect(h.items.map((i) => i.children)).toEqual([...Array(2)].flatMap(() => ['Contact field: Name', 'Custom field: Home city']));
    expect(html).toContain('136 characters left');
    expect(html).toContain('Hello Asha');
    expect(html).toContain('Ready in [Home city].');
    expect(html).toContain(words.emailEmptyValue);
    expect(html).toContain(words.maxAny);
    (h.boxes[0].onChange as (e: unknown) => void)({ target: { value: 'New' } });
    expect(onChange.mock.lastCall![0].email).toMatchObject({ subject: 'New', values: { Home_city: EMAIL.values.Home_city } });
    // A flow has its own button.
    const renderPicker = vi.fn(() => null);
    draw({ renderPicker, kinds: ['static', 'stop_link'], fields: [] });
    expect(renderPicker).toHaveBeenCalledTimes(2);
    expect(h.items).toHaveLength(0);
  });
  it('is closed without a sender name or address, but can be taken out', () => {
    h.sender = { sender_name: 'Asha Store', sender_address: null };
    expect(draw({ value: null })).toContain('href="/settings?tab=shop-customers&amp;section=marketing"');
    expect(h.switches[1].disabled).toBe(true);
    expect(draw()).toContain(words.senderMissing);
    expect(h.boxes.filter((b) => 'rows' in b)).toHaveLength(0);
    expect(h.switches[1].disabled).toBeFalsy();
    h.admin = false;
    const html = draw();
    expect(html).toContain(words.senderMissingAsk);
    expect(html).not.toContain('href=');
  });
});

describe('a refusal of the email', () => {
  const at = (html: string, part: string) => new RegExp(`id="[^"]*-${part}" role="alert"[^>]*>([^<]*)`).exec(html)?.[1];
  const refused = (code: string, field: string | null) => draw({ refusal: { code, field } });
  it('shows at the switch, at its text, or above everything', () => {
    expect(refused('fallback_email_off', 'email')).toContain(words.emailSwitchedOff);
    expect(refused('emailSenderMissing', 'email')).toContain(rules.emailSenderMissing);
    expect(at(refused('backupEmailNeedsSubject', 'email.subject'), 'subject-error')).toBe(rules.backupEmailNeedsSubject);
    expect(at(refused('invalid_rule', 'email.text'), 'text-error')).toBe(rules.backupEmailValue);
    expect(at(refused('invalid_rule', 'email.values.name'), 'subject-error')).toBe(rules.backupEmailValue);
    expect(at(refused('invalid_rule', 'email.values.Home_city'), 'text-error')).toBe(rules.backupEmailValue);
    expect(refused('invalid_rule', 'email.text')).not.toContain('data-backup-error');
    expect(refused('invalid_rule', null)).toMatch(new RegExp(`data-backup-error[^>]*>${words.backupIncomplete.replace('.', '\\.')}`));
    expect(at(refused('invalid_rule', 'max'), 'max-error')).toBe('Enter a whole number from 1 to 100,000.');
    expect(emailErrorBox(EMAIL, 'email.values.name')).toBe('email.subject');
    expect(emailErrorBox(undefined, 'template_id')).toBe('template_id');
  });
  it('of a flow comes in words, also about a value', () => {
    const errorAt = (field: string) => (field === 'email.values.Home_city' ? 'Not this one' : undefined);
    expect(at(draw({ errorAt }), 'text-error')).toBe('Not this one');
    expect(at(draw({ errorAt }), 'subject-error')).toBeUndefined();
  });
  it('points out a value that is not offered here at once', () => {
    expect(at(draw({ fields: [] }), 'subject-error')).toBe(rules.backupEmailValue);
    expect(at(draw(), 'subject-error')).toBeUndefined();
  });
});
