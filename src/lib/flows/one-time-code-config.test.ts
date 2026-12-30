import { afterEach, describe, expect, it, vi } from 'vitest';
import { FLOW_ACTION_GROUPS, discountCodeVars, makesDiscountCodes } from '@/lib/flows/types';
import { validateFlowForActivation, type FlowValidationContext } from '@/lib/flows/validate';
import { actionPickerGroups } from '@/components/flows/forms/actions-form';
import { flowVariables } from '@/components/flows/forms/variable-picker';
import { parseCampaignSendExtras, storedCampaignSendExtras } from '@/lib/whatsapp/template-send-params';
import { ONE_TIME_CODE_TOKEN, oneTimeCodesEnabled, readOneTimeCode, withOneTimeCode } from './one-time-code-config';

afterEach(() => vi.unstubAllEnvs());
const code = { type: 'create_discount_code', percent: 10, hours: 48, var_key: 'gift' };
const nodes = (action: object, text = '{{vars.gift|SALE}}') => [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'act' } },
  { node_key: 'act', node_type: 'actions', config: { actions: [action], next_node_key: 'say' } },
  { node_key: 'say', node_type: 'send_message', config: { text, next_node_key: 'end' } },
  { node_key: 'end', node_type: 'end', config: {} },
] as Parameters<typeof validateFlowForActivation>[1];
const issues = (action: object, context: FlowValidationContext = { oneTimeCodes: true }, text?: string) =>
  validateFlowForActivation({ name: 'F', trigger_type: 'manual', trigger_config: {}, entry_node_id: 'start' } as Parameters<typeof validateFlowForActivation>[0], nodes(action, text), context)
    .filter((i) => i.node_key === 'act' || i.node_key === 'say').map((i) => i.message);

describe('one-time codes (backlog 341)', () => {
  it('is on only when the switch is exactly "true"', () => {
    for (const value of [undefined, '', '1', 'TRUE', 'false']) expect(oneTimeCodesEnabled({ ONE_TIME_CODES_ENABLED: value })).toBe(false);
    expect(oneTimeCodesEnabled({ ONE_TIME_CODES_ENABLED: 'true' })).toBe(true);
  });

  it('takes whole percents from 1 to 50 and 1 to 168 hours', () => {
    expect(readOneTimeCode({ percent: 50, hours: 168 })).toEqual({ percent: 50, hours: 168 });
    for (const bad of [null, {}, { percent: 51, hours: 1 }, { percent: 0, hours: 1 }, { percent: 5.5, hours: 1 }, { percent: '10', hours: 1 }, { percent: 10, hours: 169 }, { percent: 10, hours: 0 }])
      expect(readOneTimeCode(bad)).toBeNull();
  });

  it('is part of a campaign\'s extras, never next to a fixed code', () => {
    const oneTimeCode = { percent: 10, hours: 24 };
    expect(parseCampaignSendExtras({ oneTimeCode })).toEqual({ ok: true, value: { oneTimeCode } });
    expect(storedCampaignSendExtras({ oneTimeCode })).toEqual({ oneTimeCode });
    expect(parseCampaignSendExtras({ oneTimeCode, couponCode: 'SAVE' }).ok).toBe(false);
    expect(parseCampaignSendExtras({ oneTimeCode: { percent: 51, hours: 24 } }).ok).toBe(false);
    expect(withOneTimeCode([`Use ${ONE_TIME_CODE_TOKEN}`, 'Ann'], 'ABC')).toEqual(['Use ABC', 'Ann']);
  });

  it('checks the flow action at publish and offers its variable to later messages', () => {
    expect(issues(code)).toEqual([]);
    expect(issues(code, {})).toHaveLength(1);
    expect(issues({ ...code, percent: 51 })).toEqual([expect.stringContaining('50%')]);
    for (const var_key of ['', '_code', 'a b', '1st']) expect(issues({ ...code, var_key }, { oneTimeCodes: true }, 'Hi')).toHaveLength(1);
    expect(issues({ ...code, note: 'x' })).toHaveLength(1);
    const caps = (commerce: boolean) => ({ oneTimeCodes: true, caps: { commerce } }) as unknown as FlowValidationContext;
    expect(issues(code, caps(false))).toEqual([expect.stringContaining('checkout')]);
    expect(issues(code, caps(true))).toEqual([]);
    expect(flowVariables(nodes(code) as Parameters<typeof flowVariables>[0])).toContain('gift');
    expect(discountCodeVars({ on_success_actions: [code, null, { type: 'notify_team' }] })).toEqual(['gift']);
    expect([makesDiscountCodes({ on_success_actions: [code] }), makesDiscountCodes({ actions: [{ type: 'set_field' }] }), makesDiscountCodes(null)]).toEqual([true, false, false]);
  });

  it('warns when the flow can wait longer than the code lives before the message with it', () => {
    const waits = (between: Record<string, unknown>[], action: object = code, policy?: object) => {
      const list = nodes(action) as unknown as { node_key: string; node_type: string; config: Record<string, unknown> }[];
      const chain = between.map((n, i) => ({ node_key: `w${i}`, node_type: String(n.type), config: { ...n, type: undefined, next_node_key: i + 1 < between.length ? `w${i + 1}` : 'say' } }));
      if (chain.length) list[1].config.next_node_key = 'w0';
      const found = validateFlowForActivation({ name: 'F', trigger_type: 'manual', trigger_config: {}, entry_node_id: 'start', fallback_policy: policy } as Parameters<typeof validateFlowForActivation>[0],
        [...list, ...chain] as Parameters<typeof validateFlowForActivation>[1], { oneTimeCodes: true });
      return found.filter((i) => i.node_key === 'act').map((i) => i.severity);
    };
    const days = (amount: number, over = {}) => ({ type: 'smart_delay', mode: 'duration', amount, unit: 'days', ...over });
    const ask = (over = {}) => ({ type: 'collect_input', prompt_text: 'Size?', var_key: 'size', ...over });
    expect(waits([])).toEqual([]);
    expect(waits([days(2)])).toEqual([]);
    expect(waits([days(3)])).toEqual(['warning']);
    expect(waits([days(1), days(1), ask()])).toEqual(['warning']);
    // A question waits as long as the flow's own time limit, or its timeout.
    expect(waits([ask()])).toEqual([]);
    expect(waits([ask()], code, { on_timeout_hours: 72 })).toEqual(['warning']);
    expect(waits([ask({ timeout_minutes: 60, after_timeout: 'end' })], code, { on_timeout_hours: 72 })).toEqual([]);
    // A date is not known here, and allowed hours can add a day.
    expect(waits([{ type: 'smart_delay', mode: 'until_date', date: '2027-05-01' }])).toEqual(['warning']);
    expect(waits([days(2, { send_window: { from: '09:00', to: '10:00', weekdays: [] } })])).toEqual(['warning']);
    // A loop that can go round for ever ends too.
    expect(waits([ask({ timeout_minutes: 60, after_timeout: 'w0' })])).toEqual(['warning']);
    // Nothing after the wait shows the code.
    expect(waits([days(3)], { ...code, var_key: 'other' })).toEqual([]);
  });

  it('warns when a message can show the code empty and no condition checks it', () => {
    const say = (text: string, next = 'end') => ({ type: 'send_message', text, next_node_key: next });
    const warned = (steps: Record<string, Record<string, unknown>>, first: string, context: FlowValidationContext = { oneTimeCodes: true }) => {
      const list = [...nodes(code).filter((n) => n.node_key !== 'say').map((n) => (n.node_key === 'act' ? { ...n, config: { ...n.config, next_node_key: first } } : n)),
        ...Object.entries(steps).map(([node_key, { type, ...config }]) => ({ node_key, node_type: type, config }))] as Parameters<typeof validateFlowForActivation>[1];
      return validateFlowForActivation({ name: 'F', trigger_type: 'manual', trigger_config: {}, entry_node_id: 'start' } as Parameters<typeof validateFlowForActivation>[0], list, context)
        .filter((i) => i.message.includes('can be empty')).map((i) => [i.severity, i.node_key, i.message.includes('gift is present')]);
    };
    const warning = [['warning', 'act', true]];
    const rule = (operator: string, subject_key = 'gift') => ({ subject: 'var', subject_key, operator });
    const check = (rules: object[], yes: string, no: string, match = 'all') => ({ type: 'condition', match, rules, true_next: yes, false_next: no });
    const yours = { yours: say('Your code: {{vars.gift}}'), sorry: say('Come back soon') };
    expect(warned(yours, 'yours')).toEqual(warning);
    expect(warned({ ...yours, wait: { type: 'smart_delay', mode: 'duration', amount: 1, unit: 'hours', next_node_key: 'yours' } }, 'wait')).toEqual(warning);
    expect(warned({ tpl: { type: 'send_template', template_name: 'x', body_params: ['{{vars.gift}}'], next_node_key: 'end' } }, 'tpl')).toEqual(warning);
    // Guarded: present on the way to it, absent on the other side, and the single rule of an older flow.
    expect(warned({ ...yours, c: check([rule('present')], 'yours', 'sorry') }, 'c')).toEqual([]);
    expect(warned({ ...yours, c: check([rule('absent')], 'sorry', 'yours') }, 'c')).toEqual([]);
    expect(warned({ ...yours, c: { type: 'condition', ...rule('present'), true_next: 'yours', false_next: 'sorry' } }, 'c')).toEqual([]);
    // Not a guard: the wrong side, another variable, one of several "any" rules, or a second way around the condition.
    expect(warned({ ...yours, c: check([rule('present')], 'sorry', 'yours') }, 'c')).toEqual(warning);
    expect(warned({ ...yours, c: check([rule('present', 'size')], 'yours', 'sorry') }, 'c')).toEqual(warning);
    expect(warned({ ...yours, c: check([rule('present'), rule('present', 'size')], 'yours', 'sorry', 'any') }, 'c')).toEqual(warning);
    expect(warned({ ...yours, c: check([rule('present')], 'yours', 'sorry'), sorry: say('Hm', 'yours') }, 'c')).toEqual(warning);
    // Not shown, shown with its own text for an empty value, or replaced by a fixed text first.
    expect(warned({ hi: say('Hi {{vars.gifts}}') }, 'hi')).toEqual([]);
    expect(warned({ hi: say('Use {{vars.gift|SALE}}') }, 'hi')).toEqual([]);
    expect(warned({ ...yours, set: { type: 'set_attribute', target: 'var', key: 'gift', value: 'SALE', next_node_key: 'yours' } }, 'set')).toEqual([]);
    // The switch is off: only the error about the action, as before.
    expect(warned(yours, 'yours', {})).toEqual([]);
  });

  it('shows the action in the picker only when it may be used', () => {
    expect(FLOW_ACTION_GROUPS.create_discount_code).toBe('contact');
    const offered = (on: boolean) => JSON.stringify(actionPickerGroups(false, false, false, on)).includes('create_discount_code');
    expect([offered(true), offered(false)]).toEqual([true, false]);
  });
});
