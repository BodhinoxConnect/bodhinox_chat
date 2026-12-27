import { describe, expect, it } from 'vitest';
import { FallbackRuleError, parseFallbackRule } from './rule';

const sms = { channel: 'sms', template_id: '3f0c6f0e-0f0a-4c55-9a53-0d8a4f0f6a11', values: {} };
const email = (over: object = {}) => ({ channel: 'email', subject: 'Your order', text: 'It is ready.', values: {}, ...over });
const refusal = (steps: unknown) => {
  try { parseFallbackRule({ steps }, 'flow', false); } catch (error) { if (error instanceof FallbackRuleError) return [error.code, error.field]; throw error; }
  return null;
};

describe('a refused email names its field', () => {
  it.each([
    ['empty subject', [sms, email({ subject: ' ' })], 'email.subject'], ['long subject', [email({ subject: 'x'.repeat(151) })], 'email.subject'],
    ['empty text', [sms, email({ text: '' })], 'email.text'], ['long text', [email({ text: 'x'.repeat(2001) })], 'email.text'],
    ['an SMS fault stays without one', [{ ...sms, template_id: 'x' }, email()], null], ['wrong order', [email(), sms], null], ['no steps', undefined, null], ['odd steps', [null, 3], null],
  ])('%s', (_, steps, field) => expect(refusal(steps)).toEqual(['invalid_rule', field]));
  it('a good one passes', () => expect(refusal([sms, email()])).toBeNull());
});
