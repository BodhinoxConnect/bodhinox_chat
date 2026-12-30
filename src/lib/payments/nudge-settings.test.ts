import { describe, expect, it } from 'vitest';
import { parsePaymentNudgeInput } from './nudge-settings';

const cod_prepaid = { enabled: true, percent_bps: 500, valid_hours: 6, template: { name: 'pay_now', language: 'en' } };
const reminders = { enabled: true, gap1_minutes: 180, gap2_minutes: 1440, template: null };

describe('parsePaymentNudgeInput', () => {
  it('accepts both halves, or one', () => {
    expect(parsePaymentNudgeInput({ cod_prepaid, reminders })).toEqual({ cod_prepaid, reminders });
    expect(parsePaymentNudgeInput({ reminders })).toEqual({ reminders });
    expect(parsePaymentNudgeInput({ cod_prepaid: { ...cod_prepaid, template: { name: ' pay_now ', language: 'en', extra: 1 } } })).toEqual({ cod_prepaid });
  });
  it('reads an empty second reminder as one reminder', () => {
    for (const gap2_minutes of [null, undefined]) expect(parsePaymentNudgeInput({ reminders: { ...reminders, gap2_minutes } }).reminders!.gap2_minutes).toBeNull();
  });
  it('keeps "Also on Instagram" apart from a body that does not name it (backlog 352)', () => {
    for (const instagram of [true, false]) expect(parsePaymentNudgeInput({ reminders: { ...reminders, instagram } })).toEqual({ reminders: { ...reminders, instagram } });
    expect(parsePaymentNudgeInput({ reminders }).reminders).not.toHaveProperty('instagram');
  });
  it.each([
    ['no on/off for Instagram', { reminders: { ...reminders, instagram: 'yes' } }],
    ['nothing', {}], ['no object', null], ['a list', []],
    ['0 %', { cod_prepaid: { ...cod_prepaid, percent_bps: 0 } }], ['51 %', { cod_prepaid: { ...cod_prepaid, percent_bps: 5100 } }],
    ['a fraction', { cod_prepaid: { ...cod_prepaid, percent_bps: 12.5 } }], ['text', { cod_prepaid: { ...cod_prepaid, percent_bps: '500' } }],
    ['0 hours', { cod_prepaid: { ...cod_prepaid, valid_hours: 0 } }], ['49 hours', { cod_prepaid: { ...cod_prepaid, valid_hours: 49 } }],
    ['no on/off', { cod_prepaid: { ...cod_prepaid, enabled: 'yes' } }],
    ['a template without language', { cod_prepaid: { ...cod_prepaid, template: { name: 'pay_now' } } }],
    ['29 minutes', { reminders: { ...reminders, gap1_minutes: 29 } }], ['over a week', { reminders: { ...reminders, gap1_minutes: 10_081 } }],
    ['a short second gap', { reminders: { ...reminders, gap2_minutes: 29 } }],
  ])('refuses %s', (_name, body) => {
    expect(() => parsePaymentNudgeInput(body)).toThrow(expect.objectContaining({ code: 'invalid', status: 400 }));
  });
});
