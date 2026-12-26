// v2.3-b: the Send SMS step in the validator, the preview, the graph helpers and the Failed port's reason. The real send is in sms-step.integration.test.ts.
import { describe, expect, it } from 'vitest';
import { SmsRefusedError } from '@/lib/sms/errors';
import { smsNotForPerson } from './engine/sms';
import { sendFailureCode } from './engine/send-failure';
import { deriveCanvasEdges, unlinkNodeReferences } from './edges';
import { startPreview } from './preview';
import { smsStepProblems, smsStepText, type SmsStepTemplate, type SmsTemplateLookup } from './sms-step';
import { channelScopeIssues, validateFlowForActivation, type FlowValidationContext } from './validate';

const template: SmsStepTemplate = { name: 'Sale', body: 'Hi {#alphanumeric#}. Stop: {#url#}', category: 'promotional', url_host: 'app.test',
  variables: [{ name: 'name', tag: 'alphanumeric' }, { name: 'stop', tag: 'url' }] };
const ID = 'b1de6e42-791f-49a5-9d7b-afbb2c8f40b3';
const good = { sms_template_id: ID, template, values: { name: { type: 'static', value: '{{contact.name}}' }, stop: { type: 'stop_link' } }, next_node_key: 'done' };
const lookup = (extra = {}): SmsTemplateLookup => new Map([[ID, { ...template, archived: false, tested: true, is_code: false, stop_link: true, ...extra }]]);
const keys = (config: Record<string, unknown>, templates?: SmsTemplateLookup) => smsStepProblems(config, templates).map((p) => p.key);
const nodes = (config: Record<string, unknown>) => [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'sms' } },
  { node_key: 'sms', node_type: 'send_sms', config },
  { node_key: 'done', node_type: 'handoff', config: {} },
];
const issues = (config: Record<string, unknown>, context: FlowValidationContext = {}) => validateFlowForActivation(
  { name: 'SMS', trigger_type: 'manual', trigger_config: {}, entry_node_id: 'start' }, nodes(config), context).map((i) => `${i.severity}:${i.field}`);

describe('the Send SMS step', () => {
  it('takes a complete step, with and without the saved templates', () => {
    expect(issues(good)).toEqual([]);
    expect(issues(good, { smsSteps: true, smsTemplates: lookup() })).toEqual([]);
  });

  it('refuses what cannot be sent', () => {
    expect(keys({})).toEqual(['smsNeedsTemplate']);
    expect(keys(good, new Map())).toEqual(['smsTemplateMissing']);
    expect(keys(good, lookup({ archived: true }))).toEqual(['smsTemplateArchived']);
    expect(keys(good, lookup({ is_code: true }))).toEqual(['smsTemplateCode']);
    expect(keys(good, lookup({ tested: false }))).toEqual(['smsTemplateUntested']);
    expect(keys(good, lookup({ stop_link: false }))).toEqual(['smsStopLinkHost']);
    expect(keys({ ...good, values: { ...good.values, name: { type: 'static', value: ' ' } } })).toEqual(['smsNeedsValue']);
    expect(keys({ ...good, values: { ...good.values, name: { type: 'static', value: 'x'.repeat(41) } } })).toEqual(['smsValueDoesNotFit']);
    expect(keys({ ...good, values: { ...good.values, name: { type: 'stop_link' } } })).toEqual(['smsStopLinkPlace']);
    expect(issues({ ...good, next_node_key: 'gone' })).toContain('error:next_node_key');
  });

  it('only warns about a promotional SMS without the stop link', () => {
    expect(issues({ ...good, values: { ...good.values, stop: { type: 'static', value: 'https://app.test/stop' } } })).toEqual(['warning:values']);
  });

  it('refuses it for a member who is not an admin, and leaves every other SMS as it is', () => {
    const promotional = { ...good, values: { ...good.values, stop: { type: 'static', value: 'https://app.test/stop' } } };
    expect(issues(promotional, { smsNeedsStopLink: true })).toEqual(['error:values']);
    expect(issues(promotional, { smsNeedsStopLink: false })).toEqual(['warning:values']);
    expect(issues(good, { smsNeedsStopLink: true })).toEqual([]);
  });

  it('cannot go live while the switch is off, nor in an Instagram or website-chat flow', () => {
    expect(issues(good, { smsSteps: false })).toEqual(['error:node_type']);
    for (const scope of ['instagram', 'webchat', 'any'] as const) expect(channelScopeIssues(scope, 'manual', nodes(good)).length, scope).toBeGreaterThan(0);
  });

  it('is linked, unlinked and previewed like the other messages', () => {
    const withPath = nodes({ ...good, failure_next: 'done' });
    expect(deriveCanvasEdges(withPath as never).filter((e) => e.source === 'sms').map((e) => e.target)).toEqual(['done', 'done']);
    expect((unlinkNodeReferences(withPath as never, 'done') as unknown as { node_key: string; config: { next_node_key: string } }[]).find((n) => n.node_key === 'sms')?.config.next_node_key).toBeFalsy();
    expect(smsStepText(good, (text) => text.replace('{{contact.name}}', 'Asha'))).toBe('Hi Asha. Stop: [stop]');
    expect(startPreview(nodes(good) as never, 'start').messages.find((m) => m.sms)).toMatchObject({ from: 'bot', nodeKey: 'sms' });
  });

  it('names a refusal for the Failed path, and knows which are about the person', () => {
    expect(sendFailureCode(new SmsRefusedError('daily_limit'))).toBe('sms_daily_limit');
    expect(smsNotForPerson(new SmsRefusedError('no_consent'))).toBe('no_consent');
    expect(smsNotForPerson(new SmsRefusedError('daily_limit'))).toBeNull();
    expect(smsNotForPerson(new Error('x'))).toBeNull();
  });
});
