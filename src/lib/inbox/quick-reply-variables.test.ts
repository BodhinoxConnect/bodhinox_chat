import { describe, expect, it } from 'vitest';
import {
  fillQuickReplyVariables as fill,
  QUICK_REPLY_VARIABLES,
  usesCustomVariables,
  type QuickReplyVariableContext,
} from './quick-reply-variables';

const ctx: QuickReplyVariableContext = {
  contact: {
    name: '  Priya   Sharma ',
    phone: '+91 98765 43210',
    email: 'priya@example.com',
    company: 'Kumar Ayurveda',
    city: 'Pune',
  },
  agentName: 'Ravi',
  businessName: 'Bodhinox Store',
};

describe('fillQuickReplyVariables', () => {
  it('fills every built-in variable', () => {
    const text = QUICK_REPLY_VARIABLES.map((v) => `{{${v}}}`).join('|');
    expect(fill(text, ctx)).toBe(
      'Priya|Priya Sharma|+91 98765 43210|priya@example.com|Kumar Ayurveda|Pune|Ravi|Bodhinox Store'
    );
  });

  it('accepts spaces inside the braces and any case', () => {
    expect(fill('Hi {{ first_name }}, {{ First_Name|x }}', ctx)).toBe('Hi Priya, Priya');
  });

  it('uses the trimmed backup word for a missing or empty value', () => {
    const empty = { contact: { name: '', email: null }, agentName: '  ' };
    expect(fill('Hi {{first_name| there }}', empty)).toBe('Hi there');
    expect(fill('{{email|no email}} / {{agent_name|our team}}', empty)).toBe('no email / our team');
    expect(fill('{{company|}}!', {})).toBe('!');
  });

  it('renders a missing value without a backup word as nothing', () => {
    expect(fill('Hi {{first_name}}!', { contact: null })).toBe('Hi !');
  });

  it('never puts a masked number into the message', () => {
    const masked = { contact: { phone: '+91 98•••••210' } };
    const withFallback = fill('Call {{phone|you}}', masked);
    expect(withFallback).toBe('Call you');
    const without = fill('Call {{phone}}', masked);
    expect(without).toBe('Call ');
    for (const out of [withFallback, without]) {
      expect(out).not.toContain('•');
      expect(out).not.toMatch(/\d/);
    }
  });

  it('treats an Instagram contact with no phone as missing', () => {
    expect(fill('{{phone|your number}}', { contact: { phone: '' } })).toBe('your number');
  });

  it('treats a name made only of digits as missing', () => {
    const numeric = { contact: { name: '919876543210' } };
    expect(fill('Hi {{first_name|there}} {{name|friend}}', numeric)).toBe('Hi there friend');
  });

  it('accepts contact.* names from flows', () => {
    expect(fill('{{contact.name}} {{contact.email}} {{contact.city}} {{contact.company}} {{contact.phone}}', ctx)).toBe(
      'Priya Sharma priya@example.com Pune Kumar Ayurveda +91 98765 43210'
    );
  });

  it('fills custom fields by name (any case) and by id', () => {
    const custom = {
      ...ctx,
      customFields: [
        { id: 'AAAA-1', field_name: ' Order Number ' },
        { id: 'bbbb-2', field_name: 'Plan' },
      ],
      customValues: { 'AAAA-1': ' 1042 ', 'bbbb-2': null },
    };
    expect(fill('{{custom.order number}} {{custom.aaaa-1}} {{custom.Plan|basic}}', custom)).toBe('1042 1042 basic');
  });

  it('leaves custom tokens as written when fields are not loaded or the field is unknown', () => {
    expect(fill('{{custom.Plan|x}}', ctx)).toBe('{{custom.Plan|x}}');
    expect(fill('{{custom.Nope}}', { ...ctx, customFields: [], customValues: {} })).toBe('{{custom.Nope}}');
  });

  it('leaves unknown tokens as written', () => {
    expect(fill('{{order_id}} and {{ something else |x}}', ctx)).toBe('{{order_id}} and {{ something else |x}}');
  });

  it('is a single pass: a value that looks like a token is inserted literally', () => {
    expect(fill('Hi {{name}}', { ...ctx, contact: { name: 'x {{phone}}' } })).toBe('Hi x {{phone}}');
    expect(fill('Hi {{name}}', { ...ctx, contact: { name: 'a {{agent_name}}' } })).toBe('Hi a {{agent_name}}');
    expect(fill('{{company}}', { contact: { company: '{{custom.Plan}}' }, customFields: [{ id: 'p', field_name: 'Plan' }], customValues: { p: 'secret' } })).toBe('{{custom.Plan}}');
  });

  it('keeps markup in values as the same literal text', () => {
    const script = '<script>alert(1)</script>';
    const attr = '"><img onerror=x>';
    expect(fill('{{company}} {{city}}', { contact: { company: script, city: attr } })).toBe(`${script} ${attr}`);
  });

  it('does not treat a backup word over 100 characters or with braces as a token', () => {
    const long = `{{name|${'x'.repeat(101)}}}`;
    expect(fill(long, ctx)).toBe(long);
    expect(fill('{{name|a{b}}', ctx)).toBe('{{name|a{b}}');
    expect(fill(`{{name|${'x'.repeat(100)}}}`, { contact: null })).toBe('x'.repeat(100));
  });
});

describe('usesCustomVariables', () => {
  it('spots custom tokens only', () => {
    expect(usesCustomVariables('Plan: {{ custom.Plan }}')).toBe(true);
    expect(usesCustomVariables('Plan: {{CUSTOM.plan}}')).toBe(true);
    expect(usesCustomVariables('Hi {{first_name}}')).toBe(false);
    expect(usesCustomVariables('custom.Plan')).toBe(false);
  });
});
