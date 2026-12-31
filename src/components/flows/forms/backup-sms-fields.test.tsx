// v2.3-d: the backup SMS of a Send template step: when it shows, what it writes into the step, what the server refused, and that every save keeps it.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ editor: null as Record<string, unknown> | null, templates: [] as unknown[] }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', async (original) => ({ ...(await original<typeof import('next-intl')>()),
  useTranslations: () => Object.assign((key: string, args?: { name?: string }) => (args?.name ? `${key} ${args.name}` : key), { has: () => true }) }));
vi.mock('../flow-editor-state', async (original) => ({ ...(await original<object>()), useOptionalFlowEditor: () => h.editor, useFlowEditor: () => h.editor }));
vi.mock('./use-pickers', async (original) => ({ ...(await original<object>()), useApprovedTemplates: () => h.templates }));

import { EventLine } from '@/app/(dashboard)/flows/[id]/runs/run-shared';
import type { FallbackRuleFormProps } from '@/components/sms/fallback-rule';
import { resolveFallbackPolicy } from '@/lib/flows/fallback';
import { elements, find, text } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { backupListIssues, draftPayload, publishDraft, type BuilderState } from '../flow-editor-state';
import type { BuilderNode } from '../shared';
import { revertedState } from '../version-bar';
import { BackupSmsFields, stepFallback } from './backup-sms-fields';
import { SendTemplateForm } from './integration-forms';

const RULE = { steps: [{ channel: 'sms', template_id: 't1', values: { Name: { type: 'static', value: '{{vars.x}}' }, Stop: { type: 'stop_link' } } }], on_marketing_limit: false };
const FORM = { templateId: 't1', values: RULE.steps[0].values, onMarketingLimit: false, optOutInText: false } as never;
const step = (config: Record<string, unknown> = {}): BuilderNode => ({ node_key: 'offer', node_type: 'send_template', config: { template_name: 'promo', language: 'en', ...config } });

/** The step's fields, with a step that takes what they write as the editor does. */
function fields(config: Record<string, unknown> = {}, category: string | null = 'UTILITY') {
  let node = step(config);
  const write = vi.fn((patch: Record<string, unknown>) => { node = { ...node, config: { ...node.config, ...patch } }; });
  const ui = mount(() => BackupSmsFields({ node, allNodes: [node], category, onUpdateConfig: write }));
  const form = () => { ui.rerender(); return find(elements(ui.result()), 'FallbackRuleForm')?.props as unknown as FallbackRuleFormProps | undefined; };
  return { ui, write, form, config: () => node.config };
}

beforeEach(() => {
  h.editor = { backupSms: true, sendFailurePath: false, publishIssues: [], issues: [], state: { nodes: [] } };
  h.templates = [{ id: 'w1', name: 'promo', language: 'en', category: 'UTILITY', body_text: 'Hi' }, { id: 'w2', name: 'sale', language: 'en', category: 'MARKETING', body_text: 'Hi {{1}}' }];
  vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('the form in the step', () => {
  it('shows only where the server offers it and the build has the screens', () => {
    expect(fields().form()).toBeDefined();
    h.editor!.backupSms = false;
    expect(fields({ fallback_rule: RULE }).ui.result()).toBeNull();
    h.editor!.backupSms = true;
    vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_ENABLED', '');
    expect(fields({ fallback_rule: RULE }).ui.result()).toBeNull();
    h.editor = null;
    expect(fields().ui.result()).toBeNull();
  });
  it('writes the rule once it has a template, and takes it out when switched off', () => {
    const { form, write, config } = fields();
    expect(form()!.value).toBeNull();
    form()!.onChange({ templateId: '', values: {}, onMarketingLimit: false, optOutInText: false });
    expect(config().fallback_rule).toBeUndefined();
    expect(form()!.value).toMatchObject({ templateId: '' });
    expect(form()!.errorAt!('template_id')).toContain('smsNeedsTemplate');
    form()!.onChange(FORM);
    expect(config().fallback_rule).toEqual(RULE);
    expect(form()!.value).toEqual(FORM);
    form()!.onChange(null);
    expect(write).toHaveBeenLastCalledWith({ fallback_rule: undefined });
    expect(form()!.value).toBeNull();
  });
  it('takes typed text and the stop link only, counts what is not utility as marketing, and asks nobody to confirm a stop text', () => {
    expect(fields().form()).toMatchObject({ kinds: ['static', 'stop_link'], confirmStop: false, marketing: false });
    expect(fields({}, 'MARKETING').form()!.marketing).toBe(true);
    expect(fields({}, null).form()!.marketing).toBe(true);
  });
  it('lets a typed text take the variables of the flow', () => {
    const row = fields({ fallback_rule: RULE }).form()!.renderText!({ id: 'x', label: 'Name', value: 'a', onChange: () => undefined, error: 'no' });
    expect(elements(row)[0]).toMatchObject({ name: 'TextRow', props: { id: 'x', label: 'Name', error: 'no', variables: { currentKey: 'offer' } } });
  });
  it('shows what the server refused at its field, or under the form', () => {
    h.editor!.publishIssues = [{ severity: 'warning', node_key: 'offer', field: 'fallback_rule.values.Name', message: 'Only a warning' }, { severity: 'error', node_key: 'offer', field: 'fallback_rule.values.Name', message: 'Too long' }, { severity: 'error', node_key: 'other', field: 'fallback_rule.template_id', message: 'Not this step' }];
    const { form } = fields({ fallback_rule: RULE });
    expect(form()!.errorAt!('values.Name')).toBe('Too long');
    expect(form()!.errorAt!('template_id')).toBeUndefined();
    h.editor!.publishIssues = [{ severity: 'error', node_key: 'offer', field: 'fallback_rule', message: 'Set it up again' }];
    expect(text(fields({ fallback_rule: RULE }).ui.result())).toContain('Set it up again');
  });
  it('says how it works with a Failed path where the step can have one', () => {
    expect(text(fields({ fallback_rule: RULE }).ui.result())).not.toContain('failedPath');
    expect(text(fields({ fallback_rule: RULE, failure_next: 'x' }).ui.result())).toContain('failedPath');
    h.editor!.sendFailurePath = true;
    expect(text(fields({ fallback_rule: RULE }).ui.result())).toContain('failedPath');
    expect(text(fields().ui.result())).not.toContain('failedPath');
  });
  it('says that the flow ends for who gets the SMS only when the template has reply buttons and the step no timeout', () => {
    const buttons = [{ index: 0, reply_id: 'a', title: 'A', next_node_key: '' }];
    expect(text(fields({ fallback_rule: RULE, buttons }).ui.result())).toContain('noTap');
    expect(text(fields({ fallback_rule: RULE, buttons, timeout_minutes: 60, after_timeout: '' }).ui.result())).toContain('noTap');
    expect(text(fields({ fallback_rule: RULE, buttons, timeout_minutes: 60, after_timeout: 'later' }).ui.result())).not.toContain('noTap');
    expect(text(fields({ fallback_rule: RULE, buttons: [] }).ui.result())).not.toContain('noTap');
    expect(text(fields({ buttons }).ui.result())).not.toContain('noTap');
  });
  it('keeps an email beside an SMS that has no template yet, and an email it cannot read only while no field shows it (v2.3-e)', () => {
    vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_EMAIL_ENABLED', 'true');
    const email = { channel: 'email', subject: 'Hi {{v1}}', text: 'x', values: { v1: { type: 'static', value: '{{contact.name}}' } } } as never;
    const { form, config } = fields({ fallback_rule: { steps: [email], on_marketing_limit: false } });
    expect(form()!.value).toMatchObject({ smsOff: true, email });
    form()!.onChange({ ...form()!.value!, smsOff: undefined });
    expect(config().fallback_rule).toEqual({ steps: [email], on_marketing_limit: false });
    expect(form()!.value!.smsOff).toBeUndefined();
    expect(form()!.errorAt!('template_id')).toContain('smsNeedsTemplate');
    form()!.onChange({ ...form()!.value!, templateId: 't1' });
    expect(config().fallback_rule).toMatchObject({ steps: [{ channel: 'sms', template_id: 't1' }, email] });
    form()!.onChange({ ...form()!.value!, templateId: '', values: {}, smsOff: true });
    expect(form()!.value!.smsOff).toBe(true);
    const broken = { steps: [{ channel: 'email', subject: 1 }] };
    expect(stepFallback(broken)).toMatchObject({ templateId: '', values: {} });
    expect(stepFallback(broken)).not.toHaveProperty('email');
    vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_EMAIL_ENABLED', '');
    expect(stepFallback(broken)).toMatchObject({ email: { subject: 1 } });
  });
  it('shows what the server refused about the email at its field (v2.3-e)', () => {
    vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_EMAIL_ENABLED', 'true');
    const at = (field: string, message: string) => ({ severity: 'error', node_key: 'offer', field, message });
    h.editor!.publishIssues = [at('fallback_rule.email', 'No sender'), at('fallback_rule.email.values.v1', 'Not this'), at('fallback_rule', 'The SMS is not complete')];
    const { form, ui } = fields({ fallback_rule: { steps: [{ channel: 'email', subject: '', text: 'x', values: {} }], on_marketing_limit: false }, failure_next: 'x' });
    expect(form()!.errorAt!('email')).toBe('No sender');
    expect(form()!.errorAt!('email.values.v1')).toBe('Not this');
    expect(form()!.errorAt!('email.subject')).toContain('backupEmailNeedsSubject');
    expect(text(ui.result())).not.toContain('The SMS is not complete');
    expect(text(ui.result())).toContain('failedPathAny');
  });
  it('opens a stored rule it cannot read as an empty one', () => {
    for (const raw of [{}, { steps: [] }, { steps: [{ template_id: 't1' }] }, { steps: [{ template_id: 't1', values: { a: null } }] }]) expect(stepFallback(raw)).toMatchObject({ templateId: '', values: {} });
    expect(stepFallback(null)).toBeNull();
  });
});

describe.each([['on', 'true'], ['off', '']])('with the switch %s, the rule stays', (_name, value) => {
  beforeEach(() => { vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_ENABLED', value); h.editor!.backupSms = value === 'true'; });
  const state = (node: BuilderNode) => ({ name: 'F', description: '', trigger_type: 'manual', trigger_config: {}, entry_node_id: 'offer', fallback_policy: resolveFallbackPolicy({}), test_numbers: [], nodes: [node] }) as unknown as BuilderState;
  const saved = (s: BuilderState) => (JSON.parse(JSON.stringify(draftPayload(s, 'whatsapp', null))) as { nodes: BuilderNode[] }).nodes[0].config.fallback_rule;

  it('in every save, also after the WhatsApp template was changed and after going back to the live version', () => {
    let node = step({ fallback_rule: RULE });
    expect(saved(state(node))).toEqual(RULE);
    const form = mount(() => SendTemplateForm({ node, allNodes: [node], t: ((key: string) => key) as never, onUpdateConfig: (patch) => { node = { ...node, config: { ...node.config, ...patch } }; } }));
    (elements(form.result()).find((e) => typeof e.props.onValueChange === 'function')!.props.onValueChange as (v: string) => void)('sale::en');
    expect(node.config.template_name).toBe('sale');
    expect(saved(state(node))).toEqual(RULE);
    const live = { id: 'v', version: 1, entry_node_id: 'offer', nodes: [{ node_key: 'offer', node_type: 'send_template', config: { template_name: 'promo', fallback_rule: RULE } }] };
    expect(saved(revertedState(state(step()), live))).toEqual(RULE);
  });
});

it('hands on what the server refused about a backup when the flow was to go live, and nothing else', async () => {
  const issue = { severity: 'error', scope: 'node', node_key: 'offer', field: 'fallback_rule.template_id', message: 'Choose another one' };
  const refuse = (issues: unknown) => publishDraft({ flowId: 'f', draftHash: 'h', fetcher: async () => Response.json({ error: 'No', issues }, { status: 422 }) });
  expect(await refuse([{ ...issue, field: 'template_name' }, { ...issue, severity: 'warning' }, issue])).toEqual({ kind: 'failed', message: 'No', status: 422, issues: [{ ...issue, severity: 'warning' }, issue] });
  expect(await refuse([{ ...issue, field: 'fallback_rules' }])).toEqual({ kind: 'failed', message: 'No', status: 422 });
});

it('lists what the form does not show: warnings always, errors without a form, and that nothing goes out while the switch is off', () => {
  const at = (severity: 'error' | 'warning', message: string) => ({ severity, scope: 'node' as const, node_key: 'offer', field: 'fallback_rule', message });
  const nodes = [step({ fallback_rule: RULE }), { ...step(), node_key: 'plain' }], said = [at('error', 'E'), at('warning', 'W')];
  expect(backupListIssues(nodes, said, true, true, 'Off')).toEqual([at('warning', 'W')]);
  expect(backupListIssues(nodes, said, true, false, 'Off')).toEqual(said);
  // The email has no fields while its screens are off (v2.3-e).
  const email = { ...at('error', 'M'), field: 'fallback_rule.email.text' };
  expect(backupListIssues(nodes, [email], true, true, 'Off')).toEqual([email]);
  vi.stubEnv('NEXT_PUBLIC_SEND_FALLBACK_EMAIL_ENABLED', 'true');
  expect(backupListIssues(nodes, [email], true, true, 'Off')).toEqual([]);
  // The server says it as well: once is enough.
  expect(backupListIssues(nodes, [...said, at('warning', 'Off')], false, false, 'Off')).toEqual([at('warning', 'Off'), ...said]);
  expect(backupListIssues([step()], [], false, false, 'Off')).toEqual([]);
});

it('the run log says in words that the backup SMS took over', () => {
  const line = (reason: string) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={{}} timeZone="Asia/Kolkata">
    <EventLine ev={{ id: '1', event_type: 'error', node_key: null, created_at: '2026-12-27T10:00:00Z', payload: { reason, node_type: 'send_template' } } as never} /></NextIntlClientProvider>);
  expect(line('send_failed_backup_sms')).toContain('backupSms');
  expect(line('send_failed_backup_sms')).not.toContain('reason');
  expect(line('send_failed')).toContain('reason');
});
