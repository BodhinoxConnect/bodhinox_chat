import { afterEach, describe, expect, it, vi } from 'vitest';
import { FLOW_ACTION_GROUPS, discountCodeVars, makesDiscountCodes } from '@/lib/flows/types';
import { validateFlowForActivation, type FlowValidationContext } from '@/lib/flows/validate';
import { actionPickerGroups } from '@/components/flows/forms/actions-form';
import { flowVariables } from '@/components/flows/forms/variable-picker';
import { parseCampaignSendExtras, storedCampaignSendExtras } from '@/lib/whatsapp/template-send-params';
import { ONE_TIME_CODE_TOKEN, oneTimeCodesEnabled, readOneTimeCode, withOneTimeCode } from './one-time-code-config';

afterEach(() => vi.unstubAllEnvs());
const code = { type: 'create_discount_code', percent: 10, hours: 48, var_key: 'gift' };
const nodes = (action: object, text = '{{vars.gift}}') => [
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

  it('shows the action in the picker only when it may be used', () => {
    expect(FLOW_ACTION_GROUPS.create_discount_code).toBe('contact');
    const offered = (on: boolean) => JSON.stringify(actionPickerGroups(false, false, false, on)).includes('create_discount_code');
    expect([offered(true), offered(false)]).toEqual([true, false]);
  });
});
