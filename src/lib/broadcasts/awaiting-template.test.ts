import { describe, expect, it } from 'vitest';
import type { MessageTemplate } from '@/types';
import { CAMPAIGN_SEND_EXTRAS_KEY } from '@/lib/whatsapp/template-send-params';
import { templateStillMatches } from './awaiting-template';

const template = (body_text: string, category = 'Marketing') => ({ body_text, category }) as MessageTemplate;
const mapped = { '1': { type: 'static', value: 'a' }, '2': { type: 'field', value: 'name' } };
const campaign = (template_variables: unknown, awaiting_template_category: string | null = 'Marketing') => ({ template_variables, awaiting_template_category });

describe('templateStillMatches', () => {
  it('accepts the same variables and category, and does not count the send extras', () => {
    expect(templateStillMatches(template('Hi {{1}} {{2}}'), campaign(mapped))).toBe(true);
    expect(templateStillMatches(template('Hi {{1}} {{2}}'), campaign({ ...mapped, [CAMPAIGN_SEND_EXTRAS_KEY]: { couponCode: 'X' } }))).toBe(true);
    expect(templateStillMatches(template('Hi'), campaign({}))).toBe(true);
  });
  it('refuses an added or removed variable and another category', () => {
    expect(templateStillMatches(template('Hi {{1}} {{2}} {{3}}'), campaign(mapped))).toBe(false);
    expect(templateStillMatches(template('Hi {{1}}'), campaign(mapped))).toBe(false);
    expect(templateStillMatches(template('Hi {{1}} {{2}}', 'Utility'), campaign(mapped))).toBe(false);
  });
  it('ignores a category that was not recorded', () => {
    expect(templateStillMatches(template('Hi {{1}} {{2}}', 'Utility'), campaign(mapped, null))).toBe(true);
  });
});
