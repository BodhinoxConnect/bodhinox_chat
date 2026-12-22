import { describe, expect, it } from 'vitest';
import { LeadFollowupRuleBody, resolveLeadVariables } from './lead-followup';
import { adLeadFollowupEnabled } from './lead-followup-flag';

const lead = {
  fields: [{ name: 'full_name', values: ['Asha  Rao'] }, { name: 'email', values: ['asha@example.com'] }],
  formName: 'Spring form', adName: 'Diwali\nad', campaignName: 'Festive',
};

it('the switch is on only for exactly "true"', () => {
  expect(adLeadFollowupEnabled({ AD_LEAD_FOLLOWUP_ENABLED: 'true' })).toBe(true);
  for (const value of [undefined, '', '1', 'TRUE', ' true', 'false']) expect(adLeadFollowupEnabled({ AD_LEAD_FOLLOWUP_ENABLED: value })).toBe(false);
});

describe('resolveLeadVariables', () => {
  it('fills every field, on one line each', () => {
    expect(resolveLeadVariables({ 1: 'first_name', 2: 'full_name', 3: 'email', 4: 'form_name', 5: 'ad_name', 6: 'campaign_name' }, lead))
      .toEqual(['Asha', 'Asha Rao', 'asha@example.com', 'Spring form', 'Diwali ad', 'Festive']);
    expect(resolveLeadVariables({}, lead)).toEqual([]);
  });

  it('is null when a mapped value is empty or a variable before the last one is not mapped', () => {
    expect(resolveLeadVariables({ 1: 'full_name', 2: 'email' }, { ...lead, fields: [lead.fields[0]] })).toBeNull();
    expect(resolveLeadVariables({ 2: 'full_name' }, lead)).toBeNull();
    expect(resolveLeadVariables('x', lead)).toBeNull();
  });

  it('ignores a field it does not know', () => {
    expect(resolveLeadVariables({ 1: 'full_name', 2: 'secret_field' }, lead)).toEqual(['Asha Rao']);
  });
});

describe('LeadFollowupRuleBody', () => {
  const body = { formId: '555', enabled: true, templateName: 'lead_hello', variableMap: { 1: 'full_name' }, consentConfirmed: true };
  it('accepts a full rule and a rule saved off without the confirmation', () => {
    expect(LeadFollowupRuleBody.safeParse(body).success).toBe(true);
    expect(LeadFollowupRuleBody.safeParse({ ...body, enabled: false, consentConfirmed: false }).success).toBe(true);
  });
  it('takes a daily limit from 1 to 5000, or none', () => {
    for (const dailyLimit of [1, 5000, undefined]) expect(LeadFollowupRuleBody.safeParse({ ...body, dailyLimit }).success, String(dailyLimit)).toBe(true);
    for (const dailyLimit of [0, 5001, 1.5, '200', null]) expect(LeadFollowupRuleBody.safeParse({ ...body, dailyLimit }).success, String(dailyLimit)).toBe(false);
  });
  it('refuses a bad form id, field, index or template name, and a live rule without the confirmation', () => {
    for (const bad of [{ formId: 'x1' }, { variableMap: { 1: 'phone_number' } }, { variableMap: { 21: 'full_name' } }, { templateName: 'Bad Name' }])
      expect(LeadFollowupRuleBody.safeParse({ ...body, ...bad }).success, JSON.stringify(bad)).toBe(false);
    const refused = LeadFollowupRuleBody.safeParse({ ...body, consentConfirmed: false });
    expect(refused.success ? [] : refused.error.issues.map((i) => i.message)).toEqual(['consent_required']);
  });
});
