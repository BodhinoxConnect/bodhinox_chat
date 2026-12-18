// v2.4-f: per-screen answer checks for web forms.
import { describe, expect, it } from 'vitest';
import type { FormDefinition, FormField } from '@/lib/whatsapp/forms/types';
import { publicDefinition, TEXT_ANSWER_MAX, validateAllAnswers, validateStepAnswers } from './answers';

const field = (over: Partial<FormField> & Pick<FormField, 'id' | 'type'>): FormField => ({ label: over.id, ...over });
const def = (screens: FormField[][]): FormDefinition => ({
  version: 1, screens: screens.map((fields, i) => ({ id: `S_${i}`, title: `Step ${i}`, fields, button_label: 'Next' })),
});
const one = (f: FormField, value: unknown) => validateStepAnswers(def([[f]]), 0, { [f.id]: value });
const opts = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C' }];

describe('validateStepAnswers', () => {
  it('checks text length against min, max and the hard cap', () => {
    const f = field({ id: 'name', type: 'short_text', min: 2, max: 5 });
    expect(one(f, '  ab ')).toEqual({ ok: true, answers: { name: 'ab' } });
    expect(one(f, 'a')).toEqual({ ok: false, errors: [{ field: 'name', code: 'too_short' }] });
    expect(one(f, 'abcdef')).toEqual({ ok: false, errors: [{ field: 'name', code: 'too_long' }] });
    expect(one(field({ id: 'n', type: 'long_text' }), 'x'.repeat(TEXT_ANSWER_MAX + 1))).toMatchObject({ ok: false });
    expect(one(f, 42)).toEqual({ ok: false, errors: [{ field: 'name', code: 'invalid' }] });
  });

  it('checks email and phone', () => {
    const email = field({ id: 'email', type: 'email' });
    expect(one(email, 'a@b.co')).toEqual({ ok: true, answers: { email: 'a@b.co' } });
    for (const bad of ['a@b', 'a b@c.de', '@c.de', `${'x'.repeat(250)}@c.de`]) expect(one(email, bad)).toMatchObject({ ok: false });
    const phone = field({ id: 'phone', type: 'phone' });
    expect(one(phone, '+91 98765-43210')).toEqual({ ok: true, answers: { phone: '+919876543210' } });
    expect(one(phone, '1234567')).toMatchObject({ ok: true });
    for (const bad of ['123456', '1234567890123456', '12a4567', '++1234567']) expect(one(phone, bad)).toMatchObject({ ok: false });
  });

  it('checks numbers against min and max', () => {
    const f = field({ id: 'age', type: 'number', min: 18, max: 99 });
    expect(one(f, '42')).toEqual({ ok: true, answers: { age: 42 } });
    expect(one(f, 17)).toEqual({ ok: false, errors: [{ field: 'age', code: 'out_of_range' }] });
    expect(one(f, 'Infinity')).toEqual({ ok: false, errors: [{ field: 'age', code: 'invalid' }] });
    expect(one(f, 'abc')).toEqual({ ok: false, errors: [{ field: 'age', code: 'invalid' }] });
  });

  it('takes only real calendar dates', () => {
    const f = field({ id: 'day', type: 'date' });
    expect(one(f, '2027-02-28')).toEqual({ ok: true, answers: { day: '2027-02-28' } });
    for (const bad of ['2027-02-30', '2027-2-1', 'tomorrow']) expect(one(f, bad)).toMatchObject({ ok: false });
  });

  it('takes option ids for dropdown and radio, and de-duplicated ids for checkboxes within min and max', () => {
    for (const type of ['dropdown', 'radio'] as const) {
      const f = field({ id: 'pick', type, options: opts });
      expect(one(f, 'b')).toEqual({ ok: true, answers: { pick: 'b' } });
      expect(one(f, 'B')).toEqual({ ok: false, errors: [{ field: 'pick', code: 'invalid_option' }] });
    }
    const boxes = field({ id: 'many', type: 'checkboxes', options: opts, min: 2, max: 2 });
    expect(one(boxes, ['a', 'b', 'a'])).toEqual({ ok: true, answers: { many: ['a', 'b'] } });
    expect(one(boxes, ['a', 'a'])).toEqual({ ok: false, errors: [{ field: 'many', code: 'too_few' }] });
    expect(one(boxes, ['a', 'b', 'c'])).toEqual({ ok: false, errors: [{ field: 'many', code: 'too_many' }] });
    expect(one(boxes, ['a', 'z'])).toEqual({ ok: false, errors: [{ field: 'many', code: 'invalid_option' }] });
    expect(one(boxes, 'a')).toEqual({ ok: false, errors: [{ field: 'many', code: 'invalid' }] });
  });

  it('takes opt_in as a boolean only', () => {
    const f = field({ id: 'ok', type: 'opt_in' });
    expect(one(f, true)).toEqual({ ok: true, answers: { ok: true } });
    expect(one(f, false)).toEqual({ ok: true, answers: { ok: false } });
    expect(one(f, 'yes')).toEqual({ ok: false, errors: [{ field: 'ok', code: 'invalid' }] });
    expect(one(field({ id: 'ok', type: 'opt_in', required: true }), false)).toEqual({ ok: false, errors: [{ field: 'ok', code: 'required' }] });
  });

  it('reports missing required answers, drops unknown keys and display fields, and refuses a screen out of range', () => {
    const d = def([[field({ id: 'h', type: 'heading' }), field({ id: 'name', type: 'short_text', required: true }), field({ id: 'note', type: 'short_text' })]]);
    expect(validateStepAnswers(d, 0, { name: ' ' })).toEqual({ ok: false, errors: [{ field: 'name', code: 'required' }] });
    expect(validateStepAnswers(d, 0, { name: 'Asha', h: 'x', other: 'y', note: '' })).toEqual({ ok: true, answers: { name: 'Asha' } });
    expect(validateStepAnswers(d, 1, {})).toEqual({ ok: false, errors: [{ field: '', code: 'screen' }] });
    expect(validateStepAnswers(d, 0.5, {})).toEqual({ ok: false, errors: [{ field: '', code: 'screen' }] });
    expect(validateStepAnswers(d, 0, null)).toEqual({ ok: false, errors: [{ field: 'name', code: 'required' }] });
  });
});

describe('validateAllAnswers and publicDefinition', () => {
  it('catches a missing required answer on an earlier screen', () => {
    const d = def([[field({ id: 'name', type: 'short_text', required: true })], [field({ id: 'city', type: 'short_text' })]]);
    expect(validateAllAnswers(d, { city: 'Pune' })).toEqual({ ok: false, errors: [{ field: 'name', code: 'required' }] });
    expect(validateAllAnswers(d, { name: 'Asha', city: 'Pune' })).toEqual({ ok: true, answers: { name: 'Asha', city: 'Pune' } });
  });

  it('strips save_to and leaves the stored definition alone', () => {
    const d = def([[field({ id: 'email', type: 'email', save_to: { kind: 'contact_field', field: 'email' } })]]);
    const shown = publicDefinition(d);
    expect(shown.screens[0].fields[0]).not.toHaveProperty('save_to');
    expect(d.screens[0].fields[0].save_to).toEqual({ kind: 'contact_field', field: 'email' });
  });
});
