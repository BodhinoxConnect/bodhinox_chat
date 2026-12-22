import { describe, expect, it } from 'vitest';
import {
  callOpenAt, CallHoursError, missedCallTemplateRefusal, parseCallHoursInput, type CallHoursConfig, type CallHoursInput, type MissedCallTemplate,
} from './call-hours';

// 2027-01-29 is a Friday; 10:00Z is 15:30 in India.
const fri = (time: string) => new Date(`2027-01-29T${time}:00Z`);
const config = (extra: Partial<CallHoursConfig>): CallHoursConfig => ({ mode: 'always', week: {}, timezone: 'Asia/Kolkata', workspaceHours: {}, ...extra });
const nineToSix = { fri: [{ start: '09:00', end: '18:00' }] };

describe('callOpenAt', () => {
  it('always takes calls by default, whatever the weeks say', () => {
    expect(callOpenAt(config({ week: { mon: nineToSix.fri }, workspaceHours: { mon: nineToSix.fri } }), fri('10:00'))).toBe(true);
  });

  it('follows the workspace hours in the workspace time zone', () => {
    const workspace = config({ mode: 'workspace', workspaceHours: nineToSix });
    expect(callOpenAt(workspace, fri('10:00'))).toBe(true); // 15:30
    expect(callOpenAt(workspace, fri('12:29'))).toBe(true); // 17:59
    expect(callOpenAt(workspace, fri('12:30'))).toBe(false); // 18:00
    expect(callOpenAt({ ...workspace, timezone: 'UTC' }, fri('12:30'))).toBe(true);
  });

  it("uses the number's own week, not the workspace's", () => {
    const custom = config({ mode: 'custom', week: { fri: [{ start: '20:00', end: '24:00' }] }, workspaceHours: nineToSix });
    expect(callOpenAt(custom, fri('10:00'))).toBe(false);
    expect(callOpenAt(custom, fri('18:29'))).toBe(true); // 23:59, inside a range that ends at 24:00
    expect(callOpenAt(custom, fri('18:30'))).toBe(false); // Saturday 00:00
  });

  it('counts a week with no open day, or one that cannot be read, as open', () => {
    expect(callOpenAt(config({ mode: 'workspace' }), fri('22:00'))).toBe(true);
    expect(callOpenAt(config({ mode: 'custom', week: { fri: [{ start: 'x', end: 'y' }] } }), fri('22:00'))).toBe(true);
  });
});

describe('parseCallHoursInput', () => {
  const input = (extra: Partial<CallHoursInput> = {}, missed: Partial<CallHoursInput['missed_call']> = {}): CallHoursInput => ({
    mode: 'always', week: null, ...extra, missed_call: { enabled: false, text: null, template_name: null, template_language: null, ...missed },
  });
  const codeOf = (value: CallHoursInput) => {
    try { parseCallHoursInput(value); return null; } catch (error) { return (error as CallHoursError).code; }
  };

  it('keeps a week only for custom hours, and trims texts', () => {
    expect(parseCallHoursInput(input({ mode: 'custom', week: { ...nineToSix, mon: [] } })).week).toEqual(nineToSix);
    expect(parseCallHoursInput(input({ mode: 'workspace', week: nineToSix })).week).toBeNull();
    expect(parseCallHoursInput(input({}, { enabled: true, text: '  Sorry  ', template_name: ' call_back ', template_language: 'en_US' })))
      .toMatchObject({ text: 'Sorry', templateName: 'call_back', templateLanguage: 'en_US', enabled: true });
  });

  it('refuses custom hours without an open day or with bad times', () => {
    for (const week of [null, {}, { mon: [] }, { mon: [{ start: '18:00', end: '09:00' }] }, { noday: [] }]) {
      expect(codeOf(input({ mode: 'custom', week }))).toBe('invalid_hours');
    }
  });

  it('refuses half a template, a bad name or a bad language', () => {
    expect(codeOf(input({}, { template_name: 'call_back' }))).toBe('invalid_template');
    expect(codeOf(input({}, { template_language: 'en' }))).toBe('invalid_template');
    expect(codeOf(input({}, { template_name: 'Call Back', template_language: 'en' }))).toBe('invalid_template');
    expect(codeOf(input({}, { template_name: 'call_back', template_language: 'english' }))).toBe('invalid_template');
  });

  it('refuses a message that is on but empty, or too long', () => {
    expect(codeOf(input({}, { enabled: true, text: '   ' }))).toBe('missed_call_empty');
    expect(codeOf(input({}, { text: 'x'.repeat(1025) }))).not.toBeNull();
    expect(codeOf(input({}, { enabled: true, text: 'x'.repeat(1024) }))).toBeNull();
    expect(codeOf(input({}, { enabled: true, template_name: 'call_back', template_language: 'en' }))).toBeNull();
  });
});

describe('missedCallTemplateRefusal', () => {
  const template = (extra: Partial<MissedCallTemplate> = {}): MissedCallTemplate => ({
    name: 'call_back', language: 'en_US', status: 'APPROVED', category: 'Utility', waba_id: 'w1', body_text: 'We missed your call.', ...extra,
  });

  it('accepts a plain utility template, also with a call button', () => {
    expect(missedCallTemplateRefusal(template(), 'w1')).toBeNull();
    expect(missedCallTemplateRefusal(template({ category: 'UTILITY', buttons: [{ type: 'VOICE_CALL', text: 'Call now' }] }), 'w1')).toBeNull();
  });

  it('refuses a missing one, another category, or one of another WhatsApp account', () => {
    expect(missedCallTemplateRefusal(null)).toBe('missing');
    expect(missedCallTemplateRefusal(template({ category: 'Marketing' }))).toBe('category');
    expect(missedCallTemplateRefusal(template(), 'w2')).toBe('account');
  });

  it('refuses one that needs a value at send time', () => {
    for (const extra of [
      { body_text: 'Hi {{1}}' }, { body_text: 'Hi {{first_name}}' }, { header_type: 'text', header_content: 'Hi {{1}}' }, { header_type: 'location' },
      { buttons: [{ type: 'URL', text: 'Open', url: 'https://shop.example/{{1}}' }] },
      { buttons: [{ type: 'COPY_CODE', text: 'Copy code', example: 'SAMPLE10' }] }, { template_kind: 'carousel', cards: [] },
      { template_kind: 'authentication' },
    ] as Partial<MissedCallTemplate>[]) expect(missedCallTemplateRefusal(template(extra))).toBe('needs_values');
  });
});
