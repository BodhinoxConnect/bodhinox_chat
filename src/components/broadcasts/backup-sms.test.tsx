// v2.3-d: the backup SMS in the WhatsApp campaign wizard (send, draft, copy, refusal, switch off), the line before start and the campaign page's line.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ query: '', fetch: vi.fn(), push: vi.fn(), error: vi.fn(), row: null as unknown, draft: null as unknown, backup: null as unknown, created: null as null | { status: number; body: unknown } }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', async (original) => {
  const real = await original<typeof import('next-intl')>();
  // Keys and values while a component runs alone, the real words for a rendered line.
  const runs = () => h.query !== 'html';
  const t = Object.assign((key: string, args?: object) => (args ? `${key} ${JSON.stringify(args)}` : key), { has: () => true, rich: (key: string) => key });
  return { ...real, useTranslations: (ns: string) => (runs() ? t : real.useTranslations(ns as never)), useLocale: () => (runs() ? 'en' : real.useLocale()) };
});
vi.mock('next/navigation', () => {
  const router = { push: h.push, replace: vi.fn() };
  return { useRouter: () => router, useSearchParams: () => new URLSearchParams(h.query) };
});
vi.mock('sonner', () => ({ toast: { error: h.error, success: vi.fn() } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: { enabled: ['whatsapp'] } }) }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: 'Asia/Kolkata' }) }));
vi.mock('@/hooks/use-send-guard', () => ({ useSendGuard: () => null }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({}) }));
vi.mock('@/components/settings/numbers/use-whatsapp-numbers', () => ({ useWhatsAppNumbers: () => ({ numbers: [] }), numberLabel: () => '' }));
vi.mock('@/components/broadcasts/campaign-cost', () => ({ CampaignCostEstimate: () => null, formatMinor: () => '' }));
vi.mock('@/components/broadcasts/use-sample-contact', () => ({ useSampleContact: () => ({ contact: null, customValues: new Map(), loading: false }) }));
vi.mock('@/lib/data/client', () => ({ createClient: () => ({ from: (table: string) => {
  const data = table === 'broadcasts' ? h.row : TEMPLATE;
  const query: Record<string, unknown> = { maybeSingle: async () => ({ data }), then: (done: (v: unknown) => void) => Promise.resolve({ data: [data] }).then(done) };
  for (const name of ['select', 'eq', 'in', 'order', 'limit']) query[name] = () => query;
  return query;
} }) }));

import en from '../../../messages/en.json';
import Page from '@/app/(dashboard)/broadcasts/new/page';
import { elements, find, text } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import type { MessageTemplate } from '@/types';
import type { FallbackForm } from '@/components/sms/fallback-rule';
import { BackupSmsCounts, BackupSmsLine, CampaignBackupForm } from './backup-sms';
import { Step4ScheduleSend } from './step4-schedule-send';

const ID = '6f1f3b8a-1c2d-4e5f-8a9b-0c1d2e3f4a5b', SMS = '7f1f3b8a-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const TEMPLATE = { id: '8f1f3b8a-1c2d-4e5f-8a9b-0c1d2e3f4a5b', name: 'promo', status: 'APPROVED', category: 'MARKETING', language: 'en_US', body_text: 'Hi' } as unknown as MessageTemplate;
const SAVED = { rule: { steps: [{ channel: 'sms', template_id: SMS, values: { Name: { type: 'field', value: 'name' }, Stop: { type: 'stop_link' } } }], on_marketing_limit: true }, max: 250 };
const EMAIL = { channel: 'email', subject: 'Offer', text: 'Hi {{name}}', values: { name: { type: 'field', value: 'name' } } };
const FORM: FallbackForm = { templateId: SMS, values: SAVED.rule.steps[0].values as never, onMarketingLimit: true, max: '250', optOutInText: false };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const AUDIENCE = { type: 'all' as const }, LOADED = {};
/** The bodies sent to a path. */
const sent = (path: string, method = 'POST') => h.fetch.mock.calls.filter(([url, init]) => url === path && init?.method === method).map(([, init]) => JSON.parse(init.body));

/** The wizard on its last step. */
async function wizard(query = '') {
  h.query = query;
  const Wizard = find(elements(Page()), 'NewBroadcastWizard')!.type as () => ReactNode;
  const page = mount(() => Wizard());
  await page.settle();
  const at = (name: string) => find(elements(page.result()), name)!.props as Record<string, (...args: unknown[]) => unknown> & { backup?: { form: { props: { value: FallbackForm | null; refusal: unknown; category: string; onChange: (v: FallbackForm | null) => void } }; max: number | null; check: () => boolean } };
  if (!query) { at('Step1ChooseTemplate').onSelect(TEMPLATE); await page.settle(); }
  at('Step1ChooseTemplate').onNext(); await page.settle();
  at('Step2SelectAudience').onNext(); await page.settle();
  at('Step3Personalize').onNext(); await page.settle();
  return { page, last: () => at('Step4ScheduleSend') };
}

beforeEach(() => {
  h.fetch.mockReset(); h.push.mockReset(); h.error.mockReset();
  h.row = null; h.draft = null; h.backup = null; h.created = null;
  h.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/broadcasts/create') return h.created ? json(h.created.status, h.created.body) : json(202, { id: 'new' });
    if (url === '/api/broadcasts/drafts') return h.created ? json(h.created.status, h.created.body) : json(201, { id: 'd1' });
    if (url === `/api/broadcasts/drafts/${ID}`) return json(200, init?.method === 'GET' ? { draft: h.draft } : { id: ID });
    if (url === `/api/broadcasts/${ID}/fallback`) return h.backup === 'down' ? json(500, {}) : h.backup ? json(200, h.backup) : json(404, {});
    return json(404, {});
  });
  vi.stubGlobal('window', { location: { origin: 'https://app.test', hostname: 'app.test' } });
  vi.stubGlobal('document', { querySelector: () => null });
  vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_ENABLED', 'true');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('the wizard', () => {
  it('sends the rule with the campaign, and nothing of it when it is off', async () => {
    const { page, last } = await wizard();
    expect(last().backup).toMatchObject({ max: null, form: { props: { value: null, category: 'MARKETING' } } });
    await last().onSend();
    last().backup!.form.props.onChange(FORM); await page.settle();
    expect(last().backup!.max).toBe(250);
    expect(last().backup!.check()).toBe(true);
    await last().onSend();
    const [without, withRule] = sent('/api/broadcasts/create');
    expect(without).not.toHaveProperty('fallback');
    expect(withRule.fallback).toEqual(SAVED);
  });
  it('does not start with a rule that is not complete, and shows where', async () => {
    const { page, last } = await wizard();
    last().backup!.form.props.onChange({ ...FORM, templateId: '' }); await page.settle();
    expect(last().backup!.check()).toBe(false);
    await page.settle();
    expect(last().backup!.form.props.refusal).toEqual({ code: 'smsNeedsTemplate', field: 'template_id' });
    last().backup!.form.props.onChange(FORM); await page.settle();
    expect(last().backup!.form.props.refusal).toBeNull();
  });
  it('gives a refusal of the server to the form, and leaves every other error as it was', async () => {
    const { page, last } = await wizard();
    last().backup!.form.props.onChange(FORM); await page.settle();
    h.created = { status: 400, body: { error: 'Check the backup SMS', code: 'smsTemplateUntested', field: 'template_id' } };
    await last().onSend(); await page.settle();
    expect(last().backup!.form.props.refusal).toEqual({ code: 'smsTemplateUntested', field: 'template_id' });
    last().backup!.form.props.onChange(FORM); await page.settle();
    await last().onSaveDraft(); await page.settle();
    expect(last().backup!.form.props.refusal).toEqual({ code: 'smsTemplateUntested', field: 'template_id' });
    expect(h.error).not.toHaveBeenCalled();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.created = { status: 400, body: { error: 'Nobody in this audience', code: 'campaign_input' } };
    await last().onSend();
    expect(h.error).toHaveBeenCalledWith('Nobody in this audience');
    expect(h.push).not.toHaveBeenCalled();
  });
  it('a draft keeps the rule once it has a template, and opens with it again', async () => {
    const first = await wizard();
    first.last().backup!.form.props.onChange({ ...FORM, templateId: '' }); await first.page.settle();
    await first.last().onSaveDraft();
    first.last().backup!.form.props.onChange(FORM); await first.page.settle();
    await first.last().onSaveDraft();
    const [unfinished, saved] = sent('/api/broadcasts/drafts');
    expect(unfinished).not.toHaveProperty('fallback');
    expect(saved.fallback).toEqual(SAVED);
    h.draft = saved;
    const again = await wizard(`from=${ID}&draft=1`);
    expect(again.last().backup!.form.props.value).toEqual(FORM);
    await again.last().onSaveDraft();
    expect(sent(`/api/broadcasts/drafts/${ID}`, 'PUT')[0].fallback).toEqual(SAVED);
  });
  it('a copy starts with the rule of its campaign, without one when it had none, and says when it could not be read', async () => {
    h.row = { id: ID, name: 'Diwali', channel: 'whatsapp', template_name: 'promo', template_language: 'en_US', template_variables: {}, audience_filter: { type: 'all' } };
    h.backup = { fallback: SAVED, marketing: true, counts: {} };
    expect((await wizard(`from=${ID}`)).last().backup!.form.props.value).toEqual(FORM);
    h.backup = null;
    expect((await wizard(`from=${ID}`)).last().backup!.form.props.value).toBeNull();
    expect(h.error).not.toHaveBeenCalled();
    h.backup = 'down';
    expect((await wizard(`from=${ID}`)).last().backup!.form.props.value).toBeNull();
    expect(h.error).toHaveBeenCalledOnce();
  });
  it('tells the form that the email of a campaign is always marketing, also with a Utility template (v2.3-e)', () => {
    const form = mount(() => CampaignBackupForm({ value: null, onChange: vi.fn(), category: 'UTILITY', refusal: null, sample: { contact: null, customValues: new Map() } }));
    expect(find(elements(form.result()), 'FallbackRuleForm')!.props).toMatchObject({ marketing: false, emailMarketing: true });
  });
  it('a copy keeps the email of its campaign only while the email is switched on (v2.3-e)', async () => {
    h.row = { id: ID, name: 'Diwali', channel: 'whatsapp', template_name: 'promo', template_language: 'en_US', template_variables: {}, audience_filter: { type: 'all' } };
    const copy = async (steps: unknown[]) => {
      h.backup = { fallback: { ...SAVED, rule: { ...SAVED.rule, steps } }, marketing: true, counts: {} };
      return (await wizard(`from=${ID}`)).last().backup!.form.props.value;
    };
    const both = [SAVED.rule.steps[0], EMAIL];
    expect(await copy(both)).toEqual(FORM);
    expect(await copy([EMAIL])).toBeNull();
    vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_EMAIL_ENABLED', 'true');
    expect(await copy(both)).toEqual({ ...FORM, email: EMAIL });
    expect(await copy([EMAIL])).toMatchObject({ smsOff: true, email: EMAIL });
  });
  it('sends an email alone, says who gets what, and does not lose half an email in a draft (v2.3-e)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_EMAIL_ENABLED', 'true');
    const { page, last } = await wizard();
    expect(last().backup).toMatchObject({ by: 'sms' });
    last().backup!.form.props.onChange({ ...FORM, email: EMAIL as never }); await page.settle();
    expect(last().backup).toMatchObject({ by: 'both' });
    const alone = { ...FORM, templateId: '', values: {}, smsOff: true as const, email: EMAIL as never };
    last().backup!.form.props.onChange(alone); await page.settle();
    expect(last().backup).toMatchObject({ by: 'email' });
    await last().onSend();
    expect(sent('/api/broadcasts/create')[0].fallback).toEqual({ rule: { steps: [EMAIL], on_marketing_limit: true }, max: 250 });
    last().backup!.form.props.onChange({ ...alone, email: { ...EMAIL, subject: '' } as never }); await page.settle();
    await last().onSaveDraft(); await page.settle();
    expect(sent('/api/broadcasts/drafts')).toHaveLength(0);
    expect(last().backup!.form.props.refusal).toEqual({ code: 'backupEmailNeedsSubject', field: 'email.subject' });
  });
  it('has nothing of it while the switch is off: no form, no request, no field', async () => {
    vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_ENABLED', '');
    h.draft = { name: 'x', channel: 'whatsapp', templateId: TEMPLATE.id, audience: { type: 'all' }, fallback: SAVED };
    const { last } = await wizard(`from=${ID}&draft=1`);
    expect(last().backup).toBeUndefined();
    await last().onSend(); await last().onSaveDraft();
    expect(sent('/api/broadcasts/create')[0]).not.toHaveProperty('fallback');
    expect(sent(`/api/broadcasts/drafts/${ID}`, 'PUT')[0]).not.toHaveProperty('fallback');
    h.row = { id: ID, name: 'Diwali', channel: 'whatsapp', template_name: 'promo', template_variables: {}, audience_filter: { type: 'all' } };
    await wizard(`from=${ID}`);
    expect(h.fetch.mock.calls.some(([url]) => url.endsWith('/fallback'))).toBe(false);
  });
  it('says before the start how many people may get one: the audience or the limit, whichever is smaller', async () => {
    h.fetch.mockImplementation(async (url: string) => (url === '/api/broadcasts/reach' ? json(200, { count: 40, timeZone: 'UTC' }) : json(404, {})));
    const people = async (max: number | null, check = () => true) => {
      const noop = vi.fn();
      const page = mount(() => Step4ScheduleSend({ name: 'x', onNameChange: noop, template: TEMPLATE, audience: AUDIENCE, onSend: noop, variables: {}, later: false, onLaterChange: noop, scheduleAt: '',
        onScheduleAtChange: noop, fromNumberId: null, onFromNumberChange: noop, sendWindow: null, onSendWindowChange: noop, onBack: noop, isProcessing: false, backup: { form: null, max, check } }));
      await page.settle();
      return page;
    };
    // Under the form and in the confirmation.
    const shown = async (max: number | null) => { const drawn = elements((await people(max)).result()); return ['p', 'span'].map((tag) => drawn.filter((e) => e.name === tag).map((e) => text(e.props.children)).find((x) => x.startsWith('people {'))); };
    expect(await shown(null)).toEqual([undefined, undefined]);
    expect(await shown(25)).toEqual(['people {"count":25}', 'people {"count":25}']);
    expect(await shown(1000)).toEqual(['people {"count":40}', 'people {"count":40}']);
    const by = async (way: 'email' | 'both') => { const noop = vi.fn(); const page = mount(() => Step4ScheduleSend({ name: 'x', onNameChange: noop, template: TEMPLATE, audience: AUDIENCE, onSend: noop, variables: {}, later: false, onLaterChange: noop, scheduleAt: '',
      onScheduleAtChange: noop, fromNumberId: null, onFromNumberChange: noop, sendWindow: null, onSendWindowChange: noop, onBack: noop, isProcessing: false, backup: { form: null, max: 25, by: way, check: () => true } })); await page.settle(); return text(page.result()); };
    expect(await by('email')).toContain('peopleEmail {"count":25}');
    expect(await by('both')).toContain('peopleBoth {"count":25}');
    // The confirmation opens only when the rule is complete.
    for (const complete of [false, true]) {
      const page = await people(25, () => complete);
      const dialog = () => elements(page.result()).find((e) => 'onOpenChange' in e.props)!.props;
      (dialog().onOpenChange as (open: boolean) => void)(true); await page.settle();
      expect(dialog().open).toBe(complete);
    }
  });
});
describe('the campaign page', () => {
  const html = (node: ReactNode) => { h.query = 'html'; return renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>{node}</NextIntlClientProvider>); };
  const counts = { waiting: 12, sent: 1230, delivered: 214, failed: 4, needs_review: 1, not_sent: 0 };
  it('names the parts above 0', () => {
    expect(html(<BackupSmsCounts counts={counts} />)).toContain('>Backup SMS: 12\u00a0waiting, 1,230\u00a0sent, 214\u00a0delivered, 4\u00a0failed, 1\u00a0needs\u00a0review<');
    expect(html(<BackupSmsCounts counts={{ waiting: 0, sent: 0, delivered: 0, failed: 0, needs_review: 2, not_sent: 3 }} />)).toContain('>Backup SMS: 2\u00a0need\u00a0review, 3\u00a0not\u00a0sent<');
    expect(html(<BackupSmsCounts counts={{ waiting: 0, sent: 0, delivered: 0, failed: 0, needs_review: 0, not_sent: 0 }} />)).toContain('>Backup SMS: none yet<');
  });
  it('has a line of its own for the email, and none for an SMS that is not in the rule (v2.3-e)', async () => {
    const email_counts = { waiting: 3, sent: 40, failed: 2, needs_review: 0, not_sent: 0 };
    expect(html(<BackupSmsCounts counts={email_counts} line="lineEmail" />)).toContain('>Backup email: 3\u00a0waiting, 40\u00a0sent, 2\u00a0failed<');
    const lines = async (steps: unknown[]) => {
      h.backup = { fallback: { ...SAVED, rule: { ...SAVED.rule, steps } }, marketing: true, counts, email_counts };
      const page = mount(() => BackupSmsLine({ broadcastId: ID, loaded: LOADED })); await page.settle();
      return elements(page.result()).filter((e) => e.name === 'BackupSmsCounts').map((e) => e.props);
    };
    expect(await lines([EMAIL])).toEqual([{ counts: email_counts, line: 'lineEmail' }]);
    expect(await lines([SAVED.rule.steps[0], EMAIL])).toEqual([{ counts }, { counts: email_counts, line: 'lineEmail' }]);
  });
  it('is there only for a campaign with a rule, and asks nothing while the switch is off', async () => {
    const line = async () => { const page = mount(() => BackupSmsLine({ broadcastId: ID, loaded: LOADED })); await page.settle(); return page.result(); };
    expect(await line()).toBeNull();
    h.backup = { fallback: SAVED, marketing: true, counts };
    expect(elements(await line()).filter((e) => e.name === 'BackupSmsCounts').map((e) => e.props)).toEqual([{ counts }]);
    h.backup = 'down';
    expect(await line()).toBeNull();
    h.fetch.mockClear();
    vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_ENABLED', '');
    expect(await line()).toBeNull();
    expect(h.fetch).not.toHaveBeenCalled();
  });
});
