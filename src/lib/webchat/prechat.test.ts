// v1.2-w5: the pre-chat form's readers (stored, admin input, public view) and a visitor's answers.
import { describe, expect, it } from 'vitest';
import {
  cleanLine, consentCovers, httpsUrl, isEmail, offForm, parseDetails, parsePrechatForm, parsePrechatInput, publicPrechat, requirementsOf, type PrechatForm,
} from './prechat';

const FIELD = '77777777-7777-4777-8777-777777777777';
const FIELD2 = '88888888-8888-4888-8888-888888888888';
const input = (over: Record<string, unknown> = {}) => ({
  mode: 'before', fields: { name: 'required', email: 'optional', phone: 'optional' },
  questions: [{ id: 'q1', label: 'Which product?', field_id: FIELD, required: false }],
  consent: { enabled: true, text: 'I agree', policy_url: 'https://example.com/privacy' },
  whatsapp_opt_in: { enabled: true, text: 'Send me offers' }, starters: ['Where is my order?'], ...over,
});
const stored = (over: Record<string, unknown> = {}): PrechatForm => parsePrechatForm({
  ...input(), consent: { ...input().consent, version: 'v2' },
  consent_history: [{ version: 'v1', text: 'Old', policy_url: null, replaced_at: '2027-01-01T00:00:00.000Z' }], ...over,
});

describe('parsePrechatForm (stored)', () => {
  it('reads a good form and falls back to OFF for anything malformed', () => {
    expect(stored().mode).toBe('before');
    expect(parsePrechatForm({})).toEqual(offForm());
    for (const bad of [null, 'x', [], { mode: 'sometimes' }, { mode: 'before' }, { mode: 'off', starters: 'x' }, { ...input(), extra: 1 },
      { mode: 'off', starters: ['ok', 5] }, { ...input() /* consent on without a version */ }])
      expect(parsePrechatForm(bad)).toEqual(offForm());
  });
});

describe('parsePrechatInput (admin)', () => {
  it('accepts a full form and trims it', () => {
    expect(parsePrechatInput(input({ starters: ['  Hi  '] }))).toMatchObject({ mode: 'before', starters: ['Hi'],
      consent: { enabled: true, text: 'I agree', policy_url: 'https://example.com/privacy' } });
    expect(parsePrechatInput({ mode: 'off', starters: ['Hi'] })).toMatchObject({ mode: 'off', starters: ['Hi'] });
  });

  it.each([
    ['not an object', 'x'],
    ['an unknown key', input({ extra: true })],
    ['an unknown field key', input({ fields: { name: 'required', age: 'required' } })],
    ['six questions', input({ questions: Array.from({ length: 6 }, (_, i) => ({ id: `q${i + 1}`, label: 'x', field_id: FIELD, required: false })) })],
    ['five starters', input({ starters: ['1', '2', '3', '4', '5'] })],
    ['duplicate question ids', input({ questions: [{ id: 'q1', label: 'a', field_id: FIELD }, { id: 'q1', label: 'b', field_id: FIELD2 }] })],
    ['two questions on one field', input({ questions: [{ id: 'q1', label: 'a', field_id: FIELD }, { id: 'q2', label: 'b', field_id: FIELD }] })],
    ['a field id that is not a uuid', input({ questions: [{ id: 'q1', label: 'a', field_id: 'x' }] })],
    ['an http policy link', input({ consent: { enabled: true, text: 'ok', policy_url: 'http://example.com' } })],
    ['a javascript policy link', input({ consent: { enabled: true, text: 'ok', policy_url: 'javascript:alert(1)' } })],
    ['control characters', input({ starters: ['a\u0007b'] })],
    ['a line break in a question', input({ questions: [{ id: 'q1', label: 'a\nb', field_id: FIELD }] })],
    ['a lone surrogate (jsonb would refuse it)', input({ starters: ['\ud800'] })],
    ['a client version', input({ consent: { enabled: true, text: 'ok', version: 'v9' } })],
    ['a client history', input({ consent_history: [] })],
    ['consent without a text', input({ consent: { enabled: true, text: ' ' } })],
    ['mode on with nothing to ask', { mode: 'after', starters: ['Hi'] }],
  ])('refuses %s', (_name, body) => {
    expect(parsePrechatInput(body)).toBeNull();
  });

  it('allows line breaks in the consent text', () => {
    expect(parsePrechatInput(input({ consent: { enabled: true, text: 'a\r\nb' } }))?.consent.text).toBe('a\nb');
  });
});

describe('publicPrechat and requirementsOf', () => {
  it('never carries a custom field id or an earlier wording', () => {
    const view = publicPrechat(stored());
    const text = JSON.stringify(view);
    expect(text).not.toContain(FIELD);
    expect(text).not.toContain('field_id');
    expect(text).not.toContain('history');
    expect(view.consent).toEqual({ enabled: true, text: 'I agree', policy_url: 'https://example.com/privacy', version: 'v2' });
    expect(publicPrechat(stored({ fields: { name: 'required' } })).whatsapp_opt_in.enabled).toBe(false);
  });

  it('asks for consent and details only in before mode', () => {
    expect(requirementsOf(stored())).toEqual({ consent: true, lead: true });
    expect(requirementsOf(stored({ mode: 'after' }))).toEqual({ consent: false, lead: false });
    expect(requirementsOf(stored({ fields: { name: 'optional' } }))).toEqual({ consent: true, lead: false });
    expect(requirementsOf(offForm())).toEqual({ consent: false, lead: false });
  });
});

describe('parseDetails', () => {
  const good = { name: ' Asha ', email: 'asha@example.com', phone: '+91 98765 43210', answers: { q1: 'Shoes', q9: 'ignored', __proto__: 'x' },
    consent: true, consent_version: 'v2', whatsapp_opt_in: true };
  const code = (body: Record<string, unknown>, form = stored()) => {
    const result = parseDetails(body, form);
    return result.ok ? 'ok' : result.code;
  };

  it('reads what the form asks and ignores the rest', () => {
    expect(parseDetails(good, stored())).toEqual({ ok: true, details: { name: 'Asha', email: 'asha@example.com', phone: '919876543210',
      answers: [{ fieldId: FIELD, value: 'Shoes' }], consentVersion: 'v2', whatsappOptIn: true } });
    const nameOnly = stored({ fields: { name: 'optional' }, questions: [] });
    expect(parseDetails({ ...good, email: 5 }, nameOnly)).toMatchObject({ ok: true, details: { email: null, phone: null, answers: [], whatsappOptIn: false } });
  });

  it('needs an exact true and a known wording for consent', () => {
    for (const consent of [undefined, false, 'true', 1]) expect(code({ ...good, consent })).toBe('consent_required');
    for (const consent_version of [undefined, 'v9', 5]) expect(code({ ...good, consent_version })).toBe('consent_required');
    // The wording the visitor saw, replaced while the chat was open, is recorded as that one.
    expect(parseDetails({ ...good, consent_version: 'v1' }, stored())).toMatchObject({ ok: true, details: { consentVersion: 'v1' } });
    const none = stored({ consent: { enabled: false, text: '', policy_url: null, version: '' } });
    expect(parseDetails(good, none)).toMatchObject({ ok: true, details: { consentVersion: null } });
  });

  it('refuses missing required values and bad formats', () => {
    for (const body of [{ ...good, name: '' }, { ...good, name: 'x'.repeat(121) }, { ...good, name: 'a\u0000b' }, { ...good, email: 'nope' },
      { ...good, phone: '98765 43210' }, { ...good, phone: '+0123456789' }, { ...good, answers: [] }, { ...good, answers: { q1: 'x'.repeat(501) } }])
      expect(code(body)).toBe('invalid');
    const required = stored({ questions: [{ id: 'q1', label: 'a', field_id: FIELD, required: true }] });
    expect(code({ ...good, answers: {} }, required)).toBe('invalid');
  });

  it('takes the offers box only for an exact true with a phone', () => {
    for (const over of [{ whatsapp_opt_in: 'true' }, { whatsapp_opt_in: undefined }, { phone: undefined }])
      expect(parseDetails({ ...good, ...over }, stored())).toMatchObject({ ok: true, details: { whatsappOptIn: false } });
  });
});

it('a consent covers the current wording, or an old one agreed to after it was replaced', () => {
  const at = (iso: string) => new Date(iso);
  expect(consentCovers(stored(), 'v2', at('2020-01-01T00:00:00Z'))).toBe(true);
  expect(consentCovers(stored(), 'v1', at('2026-12-31T23:59:59Z'))).toBe(false);
  expect(consentCovers(stored(), 'v1', at('2027-01-01T00:00:01Z'))).toBe(true);
  expect(consentCovers(stored(), 'v0', at('2027-01-02T00:00:00Z'))).toBe(false);
  expect(consentCovers(stored(), null, at('2027-01-02T00:00:00Z'))).toBe(false);
});

it('helpers', () => {
  expect(cleanLine(' a\r\n\tb ')).toBe('a   b');
  expect(cleanLine('a\u0000')).toBeNull();
  for (const ok of ['a@b.co', 'a.b+c@mail.example.com']) expect(isEmail(ok)).toBe(true);
  for (const bad of ['', 'a', 'a@b', 'a@@b.co', 'a b@c.co', '@b.co', 'a@b..co', 'a@.co', `${'a'.repeat(250)}@b.co`]) expect(isEmail(bad)).toBe(false);
  expect(httpsUrl('https://user:pw@example.com/')).toBeNull();
  expect(httpsUrl('https://example.com/p')).toBe('https://example.com/p');
});
