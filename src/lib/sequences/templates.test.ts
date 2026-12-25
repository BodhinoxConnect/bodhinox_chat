import { describe, expect, it } from 'vitest';
import { stepTemplateRefusal, type StepTemplateRow } from './templates';

const row = (body_text: string) => ({ name: 'nudge', language: 'en', status: 'APPROVED', waba_id: null, body_text, header_type: null,
  header_content: null, header_media_url: null, buttons: [], template_kind: 'standard', cards: null, lto: null }) as unknown as StepTemplateRow;

describe('stepTemplateRefusal', () => {
  it('refuses a named placeholder, which a sequence step cannot fill, and keeps numbered ones', () => {
    expect(stepTemplateRefusal(row('Hi {{first_name}}'))).toBe('template_refused');
    expect(stepTemplateRefusal(row('Hi {{1}}'))).toBeNull();
  });
});
