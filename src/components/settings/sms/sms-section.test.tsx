// Settings > Channels > SMS (v2.3-a): who sees the page, its states, a plain text for every code, the template form's rules against the
// server's, and following a test SMS until it is settled, unclear or the time is over. Rendered statically (no DOM in this suite).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));

import en from '../../../../messages/en.json';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { Sheet } from '@/components/ui/sheet';
import { SMS_UNUSED_WARNING_DAYS } from '@/lib/sms/config';
import type { SmsConnectionDto } from '@/lib/sms/connection';
import type { SmsMessageDto } from '@/lib/sms/send';
import { parseSmsTemplate, type SmsSenderDto, type SmsTemplateDto } from '@/lib/sms/templates';
import { SMS_ERROR_CODES, SMS_REASON_CODES, SMS_RENDER_CODES } from '@/lib/sms/types';
import { smsHidden, visibleSection } from '../settings-sections';
import { dailyLimitOk, entityIdOk } from './connection-card';
import { RecentCard } from './recent-card';
import { callSms, FOLLOW_TURNS, followSms, loadSms, useSmsErrorText, type SmsData, type SmsRights } from './sms-client';
import { keepsPage, SmsPanel } from './sms-section';
import { draftBody, draftProblems, toDraft, withBody, type TemplateDraft } from './template-draft';
import { TemplateForm } from './template-form';
import { closeEditing } from './templates-card';
import { closeUnlessSending, mayTestAgain, runTest, sendIsLost, TestResult, TestSms } from './test-sms';

const errors: string[] = [];
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Kolkata" onError={(error) => { errors.push(error.message); }}><ConfirmProvider>{node}</ConfirmProvider></NextIntlClientProvider>,
).replaceAll('&#x27;', "'").replaceAll('&quot;', '"');
const json = (status: number, body: unknown) => Response.json(body, { status });
const tag = (html: string, pattern: string) => html.match(new RegExp(`<(?:button|input|textarea)[^>]*${pattern}[^>]*>`))?.[0] ?? '';
const disabled = (value: string) => /\sdisabled(=""|\s|>)/.test(value);

const SENDER = '22222222-2222-4222-8222-222222222222';
const connection = (over: Partial<SmsConnectionDto> = {}): SmsConnectionDto => ({ provider: 'exotel', status: 'active', account_sid: 'acme1', region: 'in', dlt_entity_id: '1201159100000000001',
  daily_limit: 1000, last_error_code: null, last_sent_at: null, connected_at: '2026-12-26T05:00:00.000Z', ...over });
const sender = (over: Partial<SmsSenderDto> = {}): SmsSenderDto => ({ id: SENDER, header: 'BODHNX', use: 'service', archived_at: null, created_at: '2026-12-26T05:00:00.000Z', ...over });
const template = (over: Partial<SmsTemplateDto> = {}): SmsTemplateDto => ({ id: '33333333-3333-4333-8333-333333333333', name: 'Order sent', body: 'Order {#numeric#} is sent.',
  variables: [{ name: 'order', tag: 'numeric' }], dlt_template_id: '1207160000000000001', category: 'service_implicit', is_code: false, sender_id: SENDER, sender_header: 'BODHNX', url_host: null,
  tested_at: null, archived_at: null, created_at: '2026-12-26T05:00:00.000Z', last_used_at: null, unused_warning: false, unicode: false, length: 28, parts: 1, ...over });
const message = (over: Partial<SmsMessageDto> = {}): SmsMessageDto => ({ id: '44444444-4444-4444-8444-444444444444', source: 'test', status: 'accepted', reason_code: null, provider_code: null, parts: 1,
  template: { id: 't', name: 'Order sent' }, contact: null, created_at: '2026-12-26T05:00:00.000Z', accepted_at: null, delivered_at: null, ...over });
const data = (over: Partial<SmsData> = {}): SmsData => ({ connection: connection(), senders: [sender()], templates: [template()], messages: [message()], ...over });
const ADMIN: SmsRights = { channels: true, readTemplates: true, editTemplates: true, send: true };
const AGENT: SmsRights = { channels: false, readTemplates: true, editTemplates: false, send: false };
const panel = (value: Parameters<typeof SmsPanel>[0]['data'], { rights = ADMIN, locked = false } = {}) => render(<SmsPanel data={value} rights={rights} locked={locked} onReload={() => {}} />);

beforeEach(() => { h.fetch.mockReset(); errors.length = 0; });
afterEach(() => { vi.unstubAllEnvs(); expect(errors).toEqual([]); });

describe('who sees the SMS page', () => {
  it('shows it only with the build switch, and never to a viewer', () => {
    expect(smsHidden(true)).toBe(true);
    vi.stubEnv('NEXT_PUBLIC_SMS_ENABLED', 'true');
    expect(smsHidden(true)).toBe(false);
    expect(smsHidden(false)).toBe(true);
    expect(visibleSection('sms', new Set(['sms']))).toBe('whatsapp');
  });

  it('asks only for the templates as an agent, and shows them without a way to change them', async () => {
    h.fetch.mockResolvedValue(json(200, { templates: [template()] }));
    expect(await loadSms(AGENT)).toEqual({ connection: null, senders: [], templates: [template()], messages: [] });
    expect(h.fetch.mock.calls.map(([path]) => path)).toEqual(['/api/sms/templates']);
    const html = panel(data({ connection: null, senders: [], messages: [] }), { rights: AGENT });
    expect(html).toContain('Order {#numeric#} is sent.');
    expect(html).toContain(en.Sms.templates.readOnly);
    expect(html).not.toContain('<button');
    expect(html).not.toContain(en.Sms.connection.title);
  });

  it('asks for and shows a custom role only the parts whose areas it may use', async () => {
    h.fetch.mockResolvedValue(json(200, {}));
    const paths = async (rights: SmsRights) => { h.fetch.mockClear(); await loadSms(rights); return h.fetch.mock.calls.map(([path]) => String(path).replace('/api/sms/', '')); };
    const noChats = { ...ADMIN, send: false };
    expect(await paths(noChats)).toEqual(['connection', 'senders', 'templates']);
    expect(panel(data(), { rights: noChats })).toContain(en.Sms.connection.title);
    expect(panel(data(), { rights: noChats })).not.toContain(en.Sms.recent.title);
    expect(tag(panel(data(), { rights: noChats }), 'aria-label="Send a test: Order sent"')).toBe('');
    const onlyChats = { ...AGENT, send: true };
    expect(await paths(onlyChats)).toEqual(['templates', 'messages']);
    const html = panel(data({ connection: null, senders: [] }), { rights: onlyChats });
    expect(html).not.toContain(en.Sms.connection.title);
    expect(html).not.toContain(en.Sms.senders.title);
    expect(html).toContain(en.Sms.recent.title);
    expect(disabled(tag(html, 'aria-label="Send a test: Order sent"'))).toBe(false);
    expect(await paths({ ...ADMIN, readTemplates: false, editTemplates: false })).toEqual(['connection', 'senders', 'messages']);
  });
});

describe('the states of the page', () => {
  it('tells loading, switched off and a failed load apart', async () => {
    expect(panel(null)).not.toContain(en.Sms.connection.title);
    expect(panel('off')).toContain(en.Sms.switchedOff);
    const failed = panel('failed');
    expect(failed).toContain(en.Sms.loadFailed);
    expect(failed).toContain(en.UiPrimitives.retry);
    h.fetch.mockResolvedValue(json(404, { code: 'not_found' }));
    expect(await loadSms(ADMIN)).toBe('off');
    h.fetch.mockRejectedValue(new Error('offline'));
    expect(await loadSms(ADMIN)).toBe('failed');
  });

  it('switched off: an admin can still disconnect, an agent cannot', () => {
    expect(panel('off')).toContain(`aria-label="${en.Sms.connection.more}"`);
    expect(panel('off', { rights: AGENT })).toContain(en.Sms.switchedOff);
    expect(panel('off', { rights: AGENT })).not.toContain('<button');
  });

  it('a failed reload keeps the page; the full error is for the first load, also after a change of role', () => {
    expect([keepsPage('failed', ADMIN, ADMIN), keepsPage('failed', null, ADMIN), keepsPage('failed', AGENT, ADMIN), keepsPage(data(), ADMIN, ADMIN), keepsPage('off', ADMIN, ADMIN)])
      .toEqual([true, false, false, false, false]);
  });

  it('not connected: the empty key form, and no test', () => {
    const html = panel(data({ connection: null, messages: [] }));
    expect(html).toContain(en.Sms.connection.none);
    for (const id of ['sms-api-key', 'sms-api-token']) expect(tag(html, `id="${id}"`)).toMatch(/type="password"[^>]*value=""|value=""[^>]*type="password"/);
    expect(disabled(tag(html, 'aria-label="Send a test: Order sent"'))).toBe(true);
    expect(html).toContain(en.Sms.recent.none);
  });

  it('connected: the limits and the test, and no key field', () => {
    const html = panel(data({ connection: connection({ last_error_code: 'no_balance' }) }));
    expect(html).toContain(en.Sms.connection.connected);
    expect(tag(html, 'id="sms-entity"')).toContain('1201159100000000001');
    expect(html).not.toContain('id="sms-api-key"');
    expect(html).toContain(en.Sms.reasons.no_balance);
    expect(disabled(tag(html, 'aria-label="Send a test: Order sent"'))).toBe(false);
  });

  it('key refused: says so, asks for a new key and allows no test', () => {
    const html = panel(data({ connection: connection({ status: 'key_invalid', last_error_code: 'key_invalid' }) }));
    expect(html).toMatch(new RegExp(`role="alert"[^>]*>${en.Sms.connection.keyRefused}`));
    expect(html).toContain('id="sms-api-key"');
    expect(disabled(tag(html, 'aria-label="Send a test: Order sent"'))).toBe(true);
  });

  it('no sender, no template, archived rows and one that is not used for 75 days', () => {
    expect(panel(data({ senders: [], templates: [] }))).toContain(en.Sms.templates.senderFirst);
    expect(panel(data({ templates: [] }))).toContain(en.Sms.templates.none);
    const html = panel(data({ templates: [template({ unused_warning: true })] }));
    expect(html).toContain(`Not used for ${SMS_UNUSED_WARNING_DAYS} days`);
    expect(panel(data({ templates: [template({ archived_at: '2026-12-26T05:00:00.000Z' })] }))).not.toContain('Send a test: Order sent');
  });

  it('without the plan feature nothing can be added, but the connection can still be removed', () => {
    const html = panel(data(), { locked: true });
    expect(html).not.toContain('id="sms-api-key"');
    expect(disabled(tag(html, 'aria-label="Send a test: Order sent"'))).toBe(true);
    // Its More menu holds Disconnect.
    expect(html).toContain(`aria-label="${en.Sms.connection.more}"`);
  });

  it('checks the entity id and the daily limit as the server does', () => {
    expect([entityIdOk('123456789'), entityIdOk(' 1234567890 '), entityIdOk('12345678x0')]).toEqual([false, true, false]);
    expect(['0', '1', '100000', '100001', '1.5', ''].map(dailyLimitOk)).toEqual([false, true, true, false, false, false]);
  });
});

describe('plain texts', () => {
  it('has one for every error, render and reason code, and for the statuses without a code', () => {
    const seen: string[] = [];
    function Texts() {
      const text = useSmsErrorText();
      for (const code of [...SMS_ERROR_CODES, ...SMS_RENDER_CODES, 'plan_limit', 'forbidden', 'too_many']) seen.push(text(code));
      return <>{text('anything else')}</>;
    }
    expect(render(<Texts />)).toBe(en.Sms.errors.generic);
    expect(seen).not.toContain(en.Sms.errors.generic);
    for (const code of SMS_REASON_CODES) expect(en.Sms.reasons[code], code).toBeTruthy();
  });

  it('shows a reason in the recent list, and an unclear one with the warning and the way to Needs review', () => {
    const html = render(<RecentCard onRefresh={() => {}} messages={[message({ id: 'a', status: 'failed', reason_code: 'opted_out', provider_code: '23020' }), message({ id: 'b', status: 'unclear', reason_code: 'outcome_unknown' })]} />);
    expect(html).toContain(`${en.Sms.reasons.opted_out} (Exotel code 23020)`);
    expect(html).toContain('do not send again until you have checked');
    expect(html).toContain('href="/settings?tab=needs-review"');
  });
});

describe('the template form', () => {
  const draft = (over: Partial<TemplateDraft> = {}): TemplateDraft => ({ ...toDraft(template()), ...over });

  it('shows the DLT sentence, the length and the parts, also for an Indian language', () => {
    const html = render(<Sheet open><TemplateForm template={template()} senders={[sender()]} onSaved={() => {}} /></Sheet>);
    expect(html).toContain(en.Sms.form.mustEqual);
    expect(html).toContain('28 characters, 1 SMS part.');
    expect(html).toContain('{#numeric#}');
    expect(render(<Sheet open><TemplateForm template={template({ body: 'नमस्ते'.repeat(20), variables: [] })} senders={[sender()]} onSaved={() => {}} /></Sheet>)).toContain('120 characters, 2 SMS parts. With Indian languages');
  });

  const two = [{ name: 'a', tag: 'numeric' as const }, { name: 'b', tag: 'alphanumeric' as const }];
  const three = [...two, { name: 'c', tag: 'url' as const }];
  it.each([
    ['another word', 'Hi {#var#}, order {#var#}.', two, 'Hello {#var#}, order {#var#}.', ['a', 'b']],
    ['first mark removed', 'Hi {#var#}, order {#var#}.', two, 'Hi, order {#var#}.', ['b']],
    ['first of two equal neighbours removed', 'Hi {#var#} {#var#} bye', two, 'Hi {#var#} bye', ['']],
    ['middle mark removed', 'A {#var#} B {#var#} C {#var#}', three, 'A {#var#} B C {#var#}', ['a', 'c']],
    ['mark added in front', 'Hi {#var#}, order {#var#}.', two, '{#var#} Hi {#var#}, order {#var#}.', ['', 'a', 'b']],
    ['mark added at the end', 'Hi {#var#}, order {#var#}.', two, 'Hi {#var#}, order {#var#}. {#var#}', ['a', 'b', '']],
    ['another tag', 'Hi {#var#}, order {#var#}.', two, 'Hi {#numeric#}, order {#var#}.', ['', 'b']],
    ['another text pasted', 'Hi {#var#}, order {#var#}.', two, 'Dear {#var#}: code {#var#}!', ['', '']],
  ])('keeps a name only with its own mark: %s', (_name, body, variables, next, names) => {
    const start = toDraft(template({ body, variables }));
    const changed = withBody(start, next);
    expect(changed.variables.map((v) => v.name)).toEqual(names);
    for (const v of changed.variables) expect(v.tag).toBe(three.find((known) => known.name === v.name)?.tag ?? '');
    names.forEach((name, i) => expect(draftProblems(changed)[`var-${i}`]).toBe(name ? undefined : 'required'));
    // Over a text that is broken for a moment the result is the same.
    expect(withBody(withBody(start, `${body} {#nu`), next).variables).toEqual(changed.variables);
  });

  it('a late save closes only its own form', () => {
    const saved = { key: 1, template: template() };
    const other = { key: 2, template: null };
    expect([closeEditing(saved)({ ...saved }), closeEditing(saved)(other), closeEditing(saved)(null)]).toEqual([null, other, null]);
  });

  it.each([
    ['plain', {}],
    ['joiners in a name', { variables: [{ name: '\u0928\u094d\u200d\u092f \u0915\u094d\u200c\u0937', tag: 'numeric' as const }] }],
    ['an older mark takes the chosen tag', { body: 'Hello {#var#}', variables: [{ name: 'name', tag: 'alphanumeric' as const }] }],
    ['a link with its host', { body: 'See {#url#}', variables: [{ name: 'link', tag: 'url' as const }], host: ' Example.com ' }],
    ['a host without a link is dropped', { host: 'not a host' }],
    ['promotional is never a code', { category: 'promotional' as const, isCode: true }],
    ['Windows line ends', { body: ' One\r\nTwo {#numeric#}\r\n' }],
  ])('sends what the server accepts: %s', (_name, over) => {
    expect(draftProblems(draft(over))).toEqual({});
    const sent = draftBody(draft(over));
    expect(parseSmsTemplate(sent)).toMatchObject({ name: 'Order sent', body: sent.body, variables: sent.variables, urlHost: sent.url_host, isCode: false });
  });

  it.each([
    ['name', 'required', { name: ' ' }], ['body', 'required', { body: '' }], ['body', 'broken_mark', { body: 'Hi {#name#}' }], ['body', 'too_long', { body: 'x'.repeat(2001) }],
    ['body', 'too_many', { body: '{#numeric#} '.repeat(11), variables: Array.from({ length: 11 }, (_, i) => ({ name: `v${i}`, tag: 'numeric' as const })) }],
    ['var-0', 'required', { variables: [] }], ['var-0', 'variable_name', { variables: [{ name: 'a.b', tag: 'numeric' as const }] }],
    ['var-1', 'variable_twice', { body: '{#numeric#} {#numeric#}', variables: [{ name: 'a', tag: 'numeric' as const }, { name: 'a ', tag: 'numeric' as const }] }],
    ['tag-0', 'required', { body: '{#var#}', variables: [{ name: 'a', tag: '' as const }] }],
    ['dltId', 'dlt_id', { dltId: '123' }], ['sender', 'required', { senderId: '' }], ['host', 'host', { body: '{#url#}', variables: [{ name: 'a', tag: 'url' as const }], host: 'https://example.com/x' }],
  ])('stops %s (%s) as the server would', (field, problem, over) => {
    expect(draftProblems(draft(over))[field]).toBe(problem);
    expect(() => parseSmsTemplate(draftBody(draft(over)))).toThrow();
  });
});

describe('a test SMS', () => {
  const now = () => Promise.resolve();
  const answers = (...states: (Partial<SmsMessageDto> | null)[]) => { for (const state of states) h.fetch.mockResolvedValueOnce(state ? json(200, { messages: [message(state)] }) : json(500, {})); };

  it.each(['delivered', 'failed', 'skipped', 'unclear'] as const)('follows it until it is %s, over an answer that failed, and then stops asking', async (status) => {
    answers({ status: 'queued' }, null, { status: 'accepted' }, { status });
    const seen: string[] = [];
    expect(await followSms('m1', (m) => seen.push(m.status), new AbortController().signal, now)).toBe('settled');
    expect(seen).toEqual(['queued', 'accepted', status]);
    expect(h.fetch).toHaveBeenCalledTimes(4);
    expect(h.fetch.mock.calls[0][0]).toBe('/api/sms/messages?id=m1');
  });

  it('stops after a sensible time, and as soon as the window closes', async () => {
    h.fetch.mockImplementation(async () => json(200, { messages: [message()] }));
    expect(await followSms('m1', () => {}, new AbortController().signal, now)).toBe('timeout');
    expect(h.fetch).toHaveBeenCalledTimes(FOLLOW_TURNS);
    h.fetch.mockClear();
    const closed = new AbortController();
    expect(await followSms('m1', () => closed.abort(), closed.signal, now)).toBe('stopped');
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  const run = (signal: AbortSignal) => ({ signal, onSending: vi.fn(), onProgress: vi.fn(), onRefused: vi.fn() });
  const held = () => { let answer!: (value: Response) => void; h.fetch.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; })); return answer; };
  const body = { template_id: 't', to: '9876543210', values: {} };

  it('refuses to close during the send, and closes after it', async () => {
    const answer = held();
    const sending = { current: false };
    const close = vi.fn();
    const change = closeUnlessSending(sending, close);
    const calls = { ...run(new AbortController().signal), onSending: (now: boolean) => { sending.current = now; } };
    const done = runTest(body, calls, now);
    change(false);
    expect(close).not.toHaveBeenCalled();
    answers({ status: 'accepted' }, { status: 'delivered' });
    answer(json(200, { message_id: 'm1' }));
    await done;
    expect(calls.onProgress.mock.calls.map(([p]) => [p.phase, p.message?.status])).toEqual([['following', undefined], ['following', 'accepted'], ['following', 'delivered'], ['settled', 'delivered']]);
    change(true);
    expect(close).not.toHaveBeenCalled();
    change(false);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([[200, { message_id: 'm1' }], [400, { code: 'invalid_phone' }], [500, {}]])('asks and shows nothing more when the page goes during the send (%i)', async (status, reply) => {
    const answer = held();
    const gone = new AbortController();
    const calls = run(gone.signal);
    const done = runTest(body, calls, now);
    gone.abort();
    answer(json(status, reply));
    await done;
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(calls.onProgress).not.toHaveBeenCalled();
    expect(calls.onRefused).not.toHaveBeenCalled();
    expect(calls.onSending.mock.calls).toEqual([[true], [false]]);
  });

  it('says clearly not to send again after an unclear result, and after no answer from our own server', () => {
    const unclear = { phase: 'settled', message: message({ status: 'unclear', reason_code: 'outcome_unknown' }) } as const;
    const lost = { phase: 'lost', message: null } as const;
    for (const progress of [unclear, lost]) {
      expect(render(<TestResult progress={progress} />)).toContain(en.Sms.test.doNotResend);
      expect(mayTestAgain(progress)).toBe(false);
    }
    expect(render(<TestResult progress={unclear} />)).toContain('href="/settings?tab=needs-review"');
    expect([0, 500, 503, 400, 409, 429].map(sendIsLost)).toEqual([true, true, true, false, false, false]);
  });

  it('shows each other result in words, and offers another test only after a certain end', () => {
    const delivered = { phase: 'settled', message: message({ status: 'delivered' }) } as const;
    expect(render(<TestResult progress={delivered} />)).toContain(en.Sms.test.states.delivered);
    expect(mayTestAgain(delivered)).toBe(true);
    const failed = render(<TestResult progress={{ phase: 'settled', message: message({ status: 'failed', reason_code: 'template_mismatch' }) }} />);
    expect(failed).toContain(en.Sms.reasons.template_mismatch);
    expect(failed).not.toContain(en.Sms.test.doNotResend);
    for (const status of ['queued', 'accepted'] as const) {
      const late = { phase: 'timeout', message: message({ status }) } as const;
      expect(render(<TestResult progress={late} />)).toContain(en.Sms.test[status === 'queued' ? 'timeoutQueued' : 'timeoutAccepted']);
      expect(mayTestAgain(late)).toBe(false);
    }
  });

  it('asks for the number and every variable, and reads a refusal with its variable', async () => {
    // A variable may be called "constructor": its field starts empty.
    expect(render(<Sheet open><TestSms template={template({ variables: [{ name: 'constructor', tag: 'alphanumeric' }] })} onClose={() => {}} onSending={() => {}} /></Sheet>)).not.toContain('native code');
    const html = render(<Sheet open><TestSms template={template()} onClose={() => {}} onSending={() => {}} /></Sheet>);
    expect(tag(html, 'id="sms-test-to"')).toContain('type="tel"');
    expect(html).toContain('Digits only, at most 40.');
    expect(html).toContain(en.Sms.test.cost);
    h.fetch.mockResolvedValueOnce(json(400, { code: 'missing_value', variable: 'order' })).mockResolvedValueOnce(json(429, { error: 'x' }));
    expect(await callSms('test', 'POST', {})).toEqual({ ok: false, status: 400, code: 'missing_value', variable: 'order' });
    expect(await callSms('test', 'POST', {})).toMatchObject({ code: 'too_many' });
  });
});
