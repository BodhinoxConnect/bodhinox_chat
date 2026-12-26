// v2.3-b: the SMS campaign screens: what is sent to the server, the plain words for every refusal, and what each step lets through.
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));

import en from '../../../../messages/en.json';
import { smsParts } from '@/lib/sms/parts';
import type { SmsTemplateDto } from '@/lib/sms/templates';
import { SMS_RECIPIENT_TEXT } from '@/lib/broadcasts/sms-recipient';
import type { SmsAudienceCount } from '@/lib/broadcasts/sms';
import { createSmsCampaign, createSmsResultSegment, estimateSms, SmsCampaignError, smsPauseKey, smsRecipientReason, useSmsCampaignErrorText, type SmsMappings } from './sms-client';
import { sampleSmsText, SmsPreview, storedSmsText } from './sms-preview';
import { campaignTemplates, countAllowsSend, SmsCount, SmsReviewStep, SmsTemplateStep, SmsTimeStep, SmsValuesStep, startMappings, valuesReady } from './sms-steps';
import { copiedMappings, smsSteps } from './sms-wizard';

const words = en.Campaigns.sms;
const template = (over: Partial<SmsTemplateDto> = {}): SmsTemplateDto => ({
  id: 't1', name: 'Diwali offer', body: 'Hi {#alphanumeric#}, 20% off. Stop: {#url#}', variables: [{ name: 'Name', tag: 'alphanumeric' }, { name: 'Stop', tag: 'url' }],
  dlt_template_id: '1007', category: 'promotional', is_code: false, sender_header: '600123', url_host: 'app.test', tested_at: '2026-12-01T00:00:00Z', archived_at: null, ...over,
} as SmsTemplateDto);
const count = (over: Partial<SmsAudienceCount> = {}): SmsAudienceCount => ({
  total: 10, sendable: 7, left_out: { no_consent: 2, opted_out: 1, contact_blocked: 0, no_phone: 0, missing_value: 0 }, over_limit: false, daily_limit: 1000, campaign_daily_limit: 900, ...over,
});
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="Asia/Kolkata" messages={en} onError={(error) => { throw error; }}>{node}</NextIntlClientProvider>,
);
const noop = () => undefined;
const answer = (status: number, body: unknown) => h.fetch.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
const sent = (call = 0) => JSON.parse(h.fetch.mock.calls[call][1].body);
beforeEach(() => { h.fetch.mockReset(); });

describe('what the server gets', () => {
  const mappings: SmsMappings = { Name: { type: 'csv_column', value: 'first', fallback: '  ' }, Stop: { type: 'stop_link' } };
  it('sends of a CSV only the columns a variable uses, and never the file itself', async () => {
    answer(202, { id: 'b1', recipients: 1 });
    await createSmsCampaign({ name: 'x', templateId: 't1', clientRequestId: 'r1', variables: mappings, audience: {
      type: 'csv', csvText: 'phone,first', csvFileName: 'a.csv', consentConfirmed: true, csvContacts: [{ phone: '919876543210', values: { first: 'Asha', note: 'private' } }],
    } as never });
    expect(sent()).toEqual({ name: 'x', templateId: 't1', clientRequestId: 'r1', variables: { Name: { type: 'csv_column', value: 'first' }, Stop: { type: 'stop_link' } },
      audience: { type: 'csv', consentConfirmed: true, csvContacts: [{ phone: '919876543210', values: { first: 'Asha' } }] } });
  });
  it('sends no CSV consent for another audience: the server refuses it', async () => {
    answer(200, count());
    await estimateSms('t1', { type: 'tags', tagIds: ['a'], consentConfirmed: true, allowDuplicates: true });
    expect(sent()).toEqual({ templateId: 't1', audience: { type: 'tags', tagIds: ['a'] } });
  });
  it('names a segment by the result, and by a number when the name is taken', async () => {
    answer(409, { error: 'A segment with this name already exists' });
    answer(201, { segment: { id: 's1', name: 'Offer – Received (2)' } });
    expect((await createSmsResultSegment({ id: 'b1', name: 'Offer' }, 'received', 'Received')).id).toBe('s1');
    expect(sent(1)).toEqual({ name: 'Offer – Received (2)', filter: { conditions: [{ field: 'campaign', broadcastId: 'b1', op: 'received' }] } });
  });
});

describe('the words', () => {
  function Say({ error }: { error: unknown }) { return <p>{useSmsCampaignErrorText()(error)}</p>; }
  it('has a sentence for every code the two routes refuse with', () => {
    const source = ['src/lib/broadcasts/sms.ts'].map((file) => readFileSync(file, 'utf8')).join();
    const codes = [...source.matchAll(/refuse\('([a-z_]+)'/g)].map((m) => m[1]);
    expect(codes.length).toBeGreaterThan(8);
    const generic = render(<Say error={new SmsCampaignError('nothing_known')} />);
    for (const code of [...codes, 'campaign_input', 'missing_value', 'value_too_long', 'contact_details_in_value', 'invalid_number_value'])
      expect(render(<Say error={new SmsCampaignError(code, 'why')} />), code).not.toBe(generic);
  });
  it('goes by the status for a plan, a role and too many tries, and says when there was no answer', async () => {
    for (const [status, code] of [[402, 'plan_limit'], [403, 'forbidden'], [429, 'too_many']] as const) {
      answer(status, { error: 'x', code: 'auth_error' });
      await expect(estimateSms('t1', { type: 'all' })).rejects.toMatchObject({ code });
    }
    h.fetch.mockRejectedValueOnce(new Error('network'));
    await expect(estimateSms('t1', { type: 'all' })).rejects.toMatchObject({ code: 'no_answer' });
  });
  it('names each stored pause and each reason of a person, and falls back when there is none', () => {
    expect(['token_invalid', 'payment_issue', 'template_unavailable', 'template_changed', null, 'new_one'].map(smsPauseKey))
      .toEqual(['token_invalid', 'payment_issue', 'template_unavailable', 'template_changed', 'other', 'other']);
    for (const [code, text] of Object.entries(SMS_RECIPIENT_TEXT)) {
      expect(smsRecipientReason(text)).toBe(code);
      expect(en.Sms.reasons).toHaveProperty(code);
    }
    expect(smsRecipientReason('something else')).toBeNull();
  });
});

describe('the SMS in the preview', () => {
  it('shows the sample person, the fallback, or the name of the variable, and how many SMS it is', () => {
    const sample = { contact: { name: 'Asha' }, customValues: new Map<string, string>(), origin: 'https://app.test' };
    const text = sampleSmsText(template(), { Name: { type: 'field', value: 'name' }, Stop: { type: 'stop_link' } }, sample);
    expect(text).toMatch(/^Hi Asha, 20% off\. Stop: https:\/\/app\.test\/u\/\w{10}$/);
    expect(sampleSmsText(template(), { Name: { type: 'field', value: 'name', fallback: 'friend' } }, { ...sample, contact: null })).toBe('Hi friend, 20% off. Stop: [Stop]');
    expect(render(<SmsPreview text={'x'.repeat(161)} emptyLabel="none" />)).toContain('161 characters, sent as 2 SMS');
    expect(smsParts(text).parts).toBe(1);
  });
  it('shows a stored campaign from what it kept, not from the template of today', () => {
    const stored = { $template: { body: template().body, variables: template().variables }, Name: { type: 'custom_field', value: 'uuid' }, Stop: { type: 'stop_link' } };
    expect(storedSmsText(stored, { customField: 'custom field', stopLink: 'stop link' })).toBe('Hi {custom field}, 20% off. Stop: {stop link}');
    expect(storedSmsText(undefined, { customField: '', stopLink: '' })).toBe('');
  });
});

describe('the steps', () => {
  it('leaves the values out only when there is nothing to fill in and nothing to confirm', () => {
    expect(smsSteps(template({ variables: [], category: 'service_implicit' }))).toEqual(['template', 'audience', 'time', 'review']);
    expect(smsSteps(template({ variables: [] }))).toContain('values');
  });
  it('offers live templates that are not for codes; an untested one cannot be chosen', () => {
    expect(campaignTemplates([template(), template({ id: 't2', archived_at: 'x' }), template({ id: 't3', is_code: true })]).map((x) => x.id)).toEqual(['t1']);
    const html = render(<SmsTemplateStep templates={[template({ tested_at: null })]} chosen={null} admin onChoose={noop} onNext={noop} onBack={noop} />);
    expect(html).toMatch(/<input[^>]*type="radio"[^>]*disabled/);
    expect(html).toContain(words.untestedTitle);
    expect(html).toContain('/settings?tab=sms');
  });
  it('says what to do without a template: an admin gets the link, others are told whom to ask', () => {
    const step = (admin: boolean) => render(<SmsTemplateStep templates={[]} chosen={null} admin={admin} onChoose={noop} onNext={noop} onBack={noop} />);
    expect(step(true)).toContain('/settings?tab=sms');
    expect(step(false)).toContain(words.noTemplateAgent);
    expect(step(false)).not.toContain('/settings?tab=sms');
  });
  it('starts a promotional template on the stop link when its links may go to this app', () => {
    expect(startMappings(template(), 'app.test').Stop).toEqual({ type: 'stop_link' });
    expect(startMappings(template(), 'other.test').Stop).toEqual({ type: 'static', value: '' });
    expect(startMappings(template({ category: 'service_implicit' }), 'app.test').Stop).toEqual({ type: 'static', value: '' });
  });
  it('waits for every value, and for a CSV column that is still in the file', () => {
    const ready = (Name: SmsMappings[string], columns: string[] = []) => valuesReady(template(), { Name, Stop: { type: 'stop_link' } }, columns);
    expect(ready({ type: 'static', value: ' ' })).toBe(false);
    expect(ready({ type: 'static', value: 'Asha' })).toBe(true);
    expect(ready({ type: 'csv_column', value: 'first' }, ['first'])).toBe(true);
    expect(ready({ type: 'csv_column', value: 'first' }, ['other'])).toBe(false);
    expect(valuesReady(template(), { Name: { type: 'field', value: 'name' } }, [])).toBe(false);
  });
  it('lets only an admin confirm that the text itself says how to stop', () => {
    const step = (admin: boolean) => render(<SmsValuesStep template={template({ variables: [] })} variables={{}} onChange={noop} csvColumns={[]} optOutInText={false} onOptOutInText={noop} admin={admin} onNext={noop} onBack={noop} />);
    expect(step(true)).toContain(words.stopInText);
    expect(step(false)).not.toContain(words.stopInText);
    expect(step(false)).toContain(words.stopAskAdmin);
  });
  it('says the hours and the consent rule of promotional SMS on the time step', () => {
    const step = (promotional: boolean) => render(<SmsTimeStep time={{ later: false, at: '', window: null }} onChange={noop} scheduled={null} timeZone={null} canSchedule promotional={promotional} onNext={noop} onBack={noop} />);
    expect(step(true)).toContain(words.promoRule);
    expect(step(false)).not.toContain(words.promoRule);
  });
  it('keeps of a copied campaign the values that still fit, the stop link included', () => {
    const row = { name: 'x', channel: 'sms', template_variables: { $template: { body: '' }, Name: { type: 'field', value: 'name' }, Stop: { type: 'stop_link' }, Old: { type: 'static', value: 'z' } } };
    expect(copiedMappings(template(), 'other.test', row)).toEqual({ Name: { type: 'field', value: 'name' }, Stop: { type: 'stop_link' } });
  });
});

describe('check and send', () => {
  const view = (state: Parameters<typeof SmsCount>[0]['count'], settings = true, csv = false) => render(<SmsCount count={state} parts={2} promotional csv={csv} settings={settings} onRetry={noop} />);
  it('shows who gets it, who is left out by reason, and the number of SMS', () => {
    const html = view(count(), true, true);
    for (const text of ['people of 10 will get this SMS', '3 people left out', '2 have not agreed to promotional SMS', '1 stopped SMS from you', 'about 14 in total', words.csvNoOptIn]) expect(html).toContain(text);
    expect(html).not.toContain('are blocked');
  });
  it('says so when the campaign takes more than a day', () => {
    expect(view(count({ total: 2000, sendable: 1900 }))).toContain('takes about 3 days');
    expect(view(count())).not.toContain('SMS a day');
  });
  it('sends only with people, within the limit and with a connection', () => {
    expect(countAllowsSend(count())).toBe(true);
    for (const state of [null, new SmsCampaignError('generic'), count({ sendable: 0 }), count({ over_limit: true }), count({ daily_limit: null, campaign_daily_limit: null })]) expect(countAllowsSend(state)).toBe(false);
    expect(view(count({ daily_limit: null, campaign_daily_limit: null }))).toContain('/settings?tab=sms');
    const button = (state: Parameters<typeof countAllowsSend>[0]) => render(<SmsReviewStep name="Offer" onNameChange={noop} template={template()} audienceLabel="All" when="Now" window={null}
      count={state} countView={null} sending={false} error={new SmsCampaignError('sms_not_connected')} settings onSend={noop} onBack={noop} />).match(/<button[^>]*>(?:(?!<\/button>).)*Send SMS campaign/)![0];
    expect(button(count())).not.toMatch(/ disabled=""/);
    expect(button(null)).toMatch(/ disabled=""/);
  });
});
